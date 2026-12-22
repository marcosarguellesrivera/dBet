import {
  bytesToHex,
  consensusIdenticalAggregation,
  CronCapability,
  EVMClient,
  getNetwork,
  handler,
  HTTPClient,
  type HTTPSendRequester,
  json,
  ok,
  prepareReportRequest,
  Runner,
  type Runtime,
  TxStatus,
} from "@chainlink/cre-sdk";
import { type Address, encodeAbiParameters, isAddress, parseAbiParameters, zeroAddress } from "viem";

export type Config = {
  schedule: string;
  chainSelectorName: string;
  contractAddress: string;
  gasLimit: string;
  daysAhead: number;
  maxMatches: number;
};

export type ApiMatch = {
  id: number;
  utcDate: string;
  status: string;
  homeTeam: { id: number | null } | null;
  awayTeam: { id: number | null } | null;
};

const ACTION_CREATE = 1;
const MIN_SECONDS_TO_START = 300;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

const fits = (value: number | null | undefined, max: number): value is number =>
  Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;

/** Próximos partidos válidos, empaquetados como los espera el contrato. */
export const packMatches = (matches: ApiMatch[], nowSeconds: number, maxMatches: number): bigint[] =>
  matches
    .flatMap((match) => {
      const teamA = match.homeTeam?.id;
      const teamB = match.awayTeam?.id;
      const startTime = Math.floor(Date.parse(match.utcDate) / 1000);

      if (match.status !== "SCHEDULED" && match.status !== "TIMED") return [];
      if (!fits(match.id, MAX_UINT32) || !fits(teamA, MAX_UINT16) || !fits(teamB, MAX_UINT16)) return [];
      if (!Number.isFinite(startTime) || startTime <= nowSeconds + MIN_SECONDS_TO_START) return [];

      return [{ id: match.id, teamA, teamB, startTime }];
    })
    .sort((a, b) => a.startTime - b.startTime || a.id - b.id)
    .slice(0, maxMatches)
    .map(
      (m) =>
        (BigInt(m.startTime) << 64n) | (BigInt(m.id) << 32n) | (BigInt(m.teamA) << 16n) | BigInt(m.teamB),
    );

const fetchMatches = (
  sendRequester: HTTPSendRequester,
  url: string,
  apiKey: string,
  nowSeconds: number,
  maxMatches: number,
): bigint[] => {
  const response = sendRequester
    .sendRequest({
      url,
      method: "GET",
      multiHeaders: { "X-Auth-Token": { values: [apiKey] } },
      // Los nodos comparten la respuesta: el plan gratuito permite 10 peticiones por minuto
      cacheSettings: { store: true, maxAge: "60s" },
      timeout: "10s",
    })
    .result();

  if (!ok(response)) throw new Error(`football-data respondió ${response.statusCode}`);

  const { matches } = json(response) as { matches?: ApiMatch[] };
  return packMatches(matches ?? [], nowSeconds, maxMatches);
};

export const onCronTrigger = (runtime: Runtime<Config>): string => {
  const { config } = runtime;
  if (!isAddress(config.contractAddress) || config.contractAddress === zeroAddress) {
    throw new Error("Falta contractAddress en el fichero de configuración");
  }
  const network = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName });
  if (!network) throw new Error(`Red desconocida: ${config.chainSelectorName}`);

  const now = runtime.now();
  const toDate = new Date(now.getTime() + config.daysAhead * 24 * 60 * 60 * 1000);
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const url = `https://api.football-data.org/v4/matches?status=SCHEDULED,TIMED&dateFrom=${day(now)}&dateTo=${day(toDate)}`;

  const apiKey = runtime.getSecret({ id: "API_KEY" }).result().value;
  const items = new HTTPClient()
    .sendRequest(runtime, fetchMatches, consensusIdenticalAggregation<bigint[]>())(
      url,
      apiKey,
      Math.floor(now.getTime() / 1000),
      config.maxMatches,
    )
    .result();

  if (items.length === 0) {
    runtime.log("No hay partidos nuevos que enviar");
    return "sin partidos";
  }

  const report = runtime
    .report(
      prepareReportRequest(
        encodeAbiParameters(parseAbiParameters("uint8 action, uint256[] items"), [ACTION_CREATE, items]),
      ),
    )
    .result();

  const reply = new EVMClient(network.chainSelector.selector)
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

  runtime.log(`Enviados ${items.length} partidos. Tx: ${bytesToHex(reply.txHash ?? new Uint8Array(32))}`);
  return `enviados ${items.length}`;
};

export const initWorkflow = (config: Config) => [
  handler(new CronCapability().trigger({ schedule: config.schedule }), onCronTrigger),
];

export async function main() {
  const runner = await Runner.newRunner<Config>();
  await runner.run(initWorkflow);
}
