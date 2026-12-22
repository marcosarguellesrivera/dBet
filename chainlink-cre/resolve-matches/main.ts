import {
  bytesToHex,
  consensusIdenticalAggregation,
  CronCapability,
  encodeCallMsg,
  EVMClient,
  getNetwork,
  handler,
  HTTPClient,
  type HTTPSendRequester,
  json,
  LAST_FINALIZED_BLOCK_NUMBER,
  ok,
  prepareReportRequest,
  Runner,
  type Runtime,
  TxStatus,
} from "@chainlink/cre-sdk";
import {
  type Address,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  isAddress,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
} from "viem";

export type Config = {
  schedule: string;
  chainSelectorName: string;
  contractAddress: string;
  gasLimit: string;
  maxMatches: number;
};

export type ApiMatch = {
  id: number;
  utcDate: string;
  status: string;
  score?: Score;
};

type Goals = { home?: number | null; away?: number | null };
export type Score = {
  winner: string | null;
  duration?: string;
  regularTime?: Goals | null;
};

export const dBetAbi = parseAbi([
  "function getPendingMatches(uint256 maxResults) view returns (uint256[] ids, uint256[] apiMatchIds, uint256[] startTimes)",
]);

const ACTION_SETTLE = 2;
const DAY = 24 * 60 * 60;
/** Igual que RESOLUTION_TIMEOUT en dBet.sol. */
const RESOLUTION_TIMEOUT = 3 * DAY;

export const WAIT = -1;
export const CANCEL = 0;
const WINNERS: Record<string, number> = { HOME_TEAM: 1, AWAY_TEAM: 2, DRAW: 3 };

/**
 * Resultado a los 90 minutos (1, 2 o 3), que es el que se apuesta. `winner` cuenta también la prórroga
 * y los penaltis, así que solo vale si el partido acabó en el tiempo reglamentario.
 * Sin datos suficientes devuelve undefined.
 */
export const regularTimeOutcome = (score: Score | undefined): number | undefined => {
  if (!score) return undefined;
  if (score.duration === "REGULAR") return WINNERS[score.winner ?? ""];

  const { home, away } = score.regularTime ?? {};
  if (typeof home !== "number" || typeof away !== "number") return undefined;
  if (home === away) return WINNERS.DRAW;
  return home > away ? WINNERS.HOME_TEAM : WINNERS.AWAY_TEAM;
};

/** Qué hacer con un partido empezado: 1, 2 o 3 (resultado), CANCEL o WAIT. */
export const decideOutcome = (match: ApiMatch | undefined, startTime: number, nowSeconds: number): number => {
  if (match) {
    if (match.status === "FINISHED") {
      const outcome = regularTimeOutcome(match.score);
      if (outcome) return outcome;
    }
    if (match.status === "POSTPONED" || match.status === "CANCELLED") return CANCEL;

    // Aplazado y ya con fecha nueva: la API lo devuelve otra vez como programado
    const notPlayed = match.status === "SCHEDULED" || match.status === "TIMED";
    if (notPlayed && Date.parse(match.utcDate) / 1000 - startTime > DAY) return CANCEL;
  }

  return nowSeconds > startTime + RESOLUTION_TIMEOUT ? CANCEL : WAIT;
};

const fetchOutcomes = (
  sendRequester: HTTPSendRequester,
  apiKey: string,
  apiMatchIds: number[],
  startTimes: number[],
  nowSeconds: number,
): number[] => {
  const response = sendRequester
    .sendRequest({
      url: `https://api.football-data.org/v4/matches?ids=${apiMatchIds.join(",")}`,
      method: "GET",
      multiHeaders: { "X-Auth-Token": { values: [apiKey] } },
      // Los nodos comparten la respuesta: el plan gratuito permite 10 peticiones por minuto
      cacheSettings: { store: true, maxAge: "60s" },
      timeout: "10s",
    })
    .result();

  if (!ok(response)) throw new Error(`football-data respondió ${response.statusCode}`);

  const { matches } = json(response) as { matches?: ApiMatch[] };
  if (!Array.isArray(matches)) throw new Error("Respuesta inesperada de football-data");

  const byId = new Map(matches.map((match) => [match.id, match]));
  return apiMatchIds.map((id, i) => decideOutcome(byId.get(id), startTimes[i], nowSeconds));
};

export const onCronTrigger = (runtime: Runtime<Config>): string => {
  const { config } = runtime;
  if (!isAddress(config.contractAddress) || config.contractAddress === zeroAddress) {
    throw new Error("Falta contractAddress en el fichero de configuración");
  }
  const network = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName });
  if (!network) throw new Error(`Red desconocida: ${config.chainSelectorName}`);

  const evmClient = new EVMClient(network.chainSelector.selector);
  const call = evmClient
    .callContract(runtime, {
      call: encodeCallMsg({
        from: zeroAddress,
        to: config.contractAddress as Address,
        data: encodeFunctionData({
          abi: dBetAbi,
          functionName: "getPendingMatches",
          args: [BigInt(config.maxMatches)],
        }),
      }),
      blockNumber: LAST_FINALIZED_BLOCK_NUMBER,
    })
    .result();

  const [ids, apiMatchIds, startTimes] = decodeFunctionResult({
    abi: dBetAbi,
    functionName: "getPendingMatches",
    data: bytesToHex(call.data),
  });

  if (ids.length === 0) {
    runtime.log("No hay partidos pendientes de resolver");
    return "sin pendientes";
  }

  const apiKey = runtime.getSecret({ id: "API_KEY" }).result().value;
  const outcomes = new HTTPClient()
    .sendRequest(runtime, fetchOutcomes, consensusIdenticalAggregation<number[]>())(
      apiKey,
      apiMatchIds.map(Number),
      startTimes.map(Number),
      Math.floor(runtime.now().getTime() / 1000),
    )
    .result();

  const items = ids.flatMap((id, i) => {
    const outcome = Number(outcomes[i]);
    return outcome === WAIT ? [] : [(id << 16n) | BigInt(outcome)];
  });

  if (items.length === 0) {
    runtime.log(`${ids.length} partidos pendientes, ninguno con resultado todavía`);
    return "sin cambios";
  }

  const report = runtime
    .report(
      prepareReportRequest(
        encodeAbiParameters(parseAbiParameters("uint8 action, uint256[] items"), [ACTION_SETTLE, items]),
      ),
    )
    .result();

  const reply = evmClient
    .writeReport(runtime, {
      receiver: config.contractAddress as Address,
      report,
      gasConfig: { gasLimit: config.gasLimit },
    })
    .result();

  // El forwarder no revierte si falla onReport: hay que mirar también el estado del receptor (0 = correcto)
  if (reply.txStatus !== TxStatus.SUCCESS || (reply.receiverContractExecutionStatus ?? 0) !== 0) {
    throw new Error(`El contrato no aceptó el informe: ${reply.errorMessage ?? "onReport revirtió"}`);
  }

  runtime.log(`Cerrados ${items.length} partidos. Tx: ${bytesToHex(reply.txHash ?? new Uint8Array(32))}`);
  return `cerrados ${items.length}`;
};

export const initWorkflow = (config: Config) => [
  handler(new CronCapability().trigger({ schedule: config.schedule }), onCronTrigger),
];

export async function main() {
  const runner = await Runner.newRunner<Config>();
  await runner.run(initWorkflow);
}
