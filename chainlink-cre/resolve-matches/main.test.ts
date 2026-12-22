import { describe, expect } from "bun:test";
import { getNetwork } from "@chainlink/cre-sdk";
import { addContractMock, EvmMock, HttpActionsMock, newTestRuntime, REPORT_METADATA_HEADER_LENGTH, test } from "@chainlink/cre-sdk/test";
import { bytesToHex, decodeAbiParameters, parseAbiParameters } from "viem";
import { type ApiMatch, CANCEL, type Config, dBetAbi, decideOutcome, initWorkflow, onCronTrigger, WAIT } from "./main";

const NOW = Date.UTC(2026, 11, 22, 10) / 1000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const START = NOW - 3 * HOUR;
const config: Config = {
  schedule: "0 0 * * * *",
  chainSelectorName: "ethereum-testnet-sepolia",
  contractAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  gasLimit: "3000000",
  maxMatches: 20,
};
const match = (id: number, status: string, winner: string | null = null, utc = START): ApiMatch => ({
  id,
  status,
  utcDate: new Date(utc * 1000).toISOString(),
  score: { winner, duration: "REGULAR" },
});

describe("decideOutcome", () => {
  test("traduce el resultado final", () => {
    expect(decideOutcome(match(1, "FINISHED", "HOME_TEAM"), START, NOW)).toBe(1);
    expect(decideOutcome(match(1, "FINISHED", "AWAY_TEAM"), START, NOW)).toBe(2);
    expect(decideOutcome(match(1, "FINISHED", "DRAW"), START, NOW)).toBe(3);
  });

  test("en eliminatorias cuenta el resultado a los 90 minutos", () => {
    const knockout = (duration: string, regularTime?: { home: number; away: number }): ApiMatch => ({
      ...match(1, "FINISHED"),
      score: { winner: "HOME_TEAM", duration, regularTime },
    });
    expect(decideOutcome(knockout("PENALTY_SHOOTOUT", { home: 1, away: 1 }), START, NOW)).toBe(3);
    expect(decideOutcome(knockout("EXTRA_TIME", { home: 2, away: 2 }), START, NOW)).toBe(3);
    // Sin el marcador a los 90 minutos no se adivina: se espera
    expect(decideOutcome(knockout("EXTRA_TIME"), START, NOW)).toBe(WAIT);
  });

  test("cancela aplazados, cancelados y los que ya tienen fecha nueva", () => {
    expect(decideOutcome(match(1, "POSTPONED"), START, NOW)).toBe(CANCEL);
    expect(decideOutcome(match(1, "CANCELLED"), START, NOW)).toBe(CANCEL);
    expect(decideOutcome(match(1, "TIMED", null, START + 5 * DAY), START, NOW)).toBe(CANCEL);
  });

  test("espera si se está jugando, suspendido, retrasado o sin datos", () => {
    for (const status of ["IN_PLAY", "PAUSED", "SUSPENDED", "TIMED", "FINISHED"]) {
      expect(decideOutcome(match(1, status), START, NOW)).toBe(WAIT);
    }
    expect(decideOutcome(undefined, START, NOW)).toBe(WAIT);
  });

  test("cancela pasados 3 días sin resultado, pero respeta uno que llegue tarde", () => {
    const old = NOW - 3 * DAY - 1;
    expect(decideOutcome(undefined, old, NOW)).toBe(CANCEL);
    expect(decideOutcome(match(1, "SUSPENDED", null, old), old, NOW)).toBe(CANCEL);
    expect(decideOutcome(match(1, "FINISHED", "DRAW", old), old, NOW)).toBe(3);
  });
});

const setup = (pending: [bigint[], bigint[], bigint[]], status: number, body: unknown) => {
  const runtime = newTestRuntime<Config>(new Map([["main", new Map([["API_KEY", "clave"]])]]), { timeProvider: () => NOW * 1000 }, config);
  const requests: { url: string }[] = [];
  HttpActionsMock.testInstance().sendRequest = (request) => {
    requests.push(request);
    return { statusCode: status, body: Buffer.from(JSON.stringify(body)).toString("base64") };
  };
  const selector = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName })!.chainSelector.selector;
  const contract = addContractMock(EvmMock.testInstance(selector), { address: config.contractAddress as `0x${string}`, abi: dBetAbi });
  contract.getPendingMatches = () => pending;
  return { runtime, requests, contract };
};

const start = BigInt(START);

describe("workflow", () => {
  test("usa el horario de la configuración", () => {
    expect(initWorkflow(config)[0].trigger.config.schedule).toBe(config.schedule);
  });

  test("sin pendientes no llama a la API", () => {
    const { runtime, requests } = setup([[], [], []], 200, {});
    expect(onCronTrigger(runtime)).toBe("sin pendientes");
    expect(requests).toHaveLength(0);
  });

  test("resuelve, cancela y espera en un solo informe", () => {
    const { runtime, requests, contract } = setup([[4n, 5n, 6n], [101n, 102n, 103n], [start, start, start]], 200, {
      matches: [match(103, "IN_PLAY"), match(102, "POSTPONED"), match(101, "FINISHED", "AWAY_TEAM")],
    });
    let sent: readonly [number, readonly bigint[]] | undefined;
    contract.writeReport = ({ report }) => {
      const payload = report.rawReport.slice(REPORT_METADATA_HEADER_LENGTH);
      sent = decodeAbiParameters(parseAbiParameters("uint8, uint256[]"), bytesToHex(payload));
      return { txStatus: "TX_STATUS_SUCCESS" };
    };

    expect(onCronTrigger(runtime)).toBe("cerrados 2");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("ids=101,102,103");
    expect(sent).toEqual([2, [(4n << 16n) | 2n, 5n << 16n]]);
  });

  test("si la API falla no cierra nada", () => {
    const { runtime } = setup([[4n], [101n], [start]], 500, {});
    expect(() => onCronTrigger(runtime)).toThrow("500");
  });
});
