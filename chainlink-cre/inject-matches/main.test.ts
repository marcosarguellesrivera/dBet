import { describe, expect } from "bun:test";
import { getNetwork } from "@chainlink/cre-sdk";
import { addContractMock, EvmMock, HttpActionsMock, newTestRuntime, REPORT_METADATA_HEADER_LENGTH, test } from "@chainlink/cre-sdk/test";
import { bytesToHex, decodeAbiParameters, parseAbiParameters } from "viem";
import { type ApiMatch, type Config, initWorkflow, onCronTrigger, packMatches } from "./main";

const NOW = Date.UTC(2026, 11, 22, 10) / 1000;
const config: Config = {
  schedule: "0 0 */12 * * *",
  chainSelectorName: "ethereum-testnet-sepolia",
  contractAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  gasLimit: "3000000",
  daysAhead: 7,
  maxMatches: 15,
};
const match = (id: number, hours: number, extra: Partial<ApiMatch> = {}): ApiMatch => ({
  id,
  utcDate: new Date((NOW + hours * 3600) * 1000).toISOString(),
  status: "TIMED",
  homeTeam: { id: 86 },
  awayTeam: { id: 81 },
  ...extra,
});
const apiId = (packed: bigint) => Number((packed >> 32n) & 0xffffffffn);

describe("packMatches", () => {
  test("empaqueta, ordena por fecha y respeta el máximo", () => {
    const packed = packMatches([match(3, 30), match(1, 10), match(2, 20)], NOW, 2);
    expect(packed.map(apiId)).toEqual([1, 2]);
    expect(packed[0]).toBe((BigInt(NOW + 36000) << 64n) | (1n << 32n) | (86n << 16n) | 81n);
  });

  test("descarta equipos sin definir, ids que no caben, empezados y aplazados", () => {
    const bad = [
      match(1, 10, { homeTeam: { id: null } }),
      match(2, 10, { awayTeam: { id: 70000 } }),
      match(3, -1),
      match(4, 10, { status: "POSTPONED" }),
    ];
    expect(packMatches(bad, NOW, 15)).toEqual([]);
  });
});

const setup = (status: number, body: unknown) => {
  const runtime = newTestRuntime<Config>(new Map([["main", new Map([["API_KEY", "clave"]])]]), { timeProvider: () => NOW * 1000 }, config);
  const requests: { url: string }[] = [];
  HttpActionsMock.testInstance().sendRequest = (request) => {
    requests.push(request);
    return { statusCode: status, body: Buffer.from(JSON.stringify(body)).toString("base64") };
  };
  const selector = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName })!.chainSelector.selector;
  const contract = addContractMock(EvmMock.testInstance(selector), { address: config.contractAddress as `0x${string}`, abi: [] });
  return { runtime, requests, contract };
};

describe("workflow", () => {
  test("usa el horario de la configuración", () => {
    expect(initWorkflow(config)[0].trigger.config.schedule).toBe(config.schedule);
  });

  test("envía al contrato un informe de creación", () => {
    const { runtime, requests, contract } = setup(200, { matches: [match(7, 10)] });
    let sent: readonly [number, readonly bigint[]] | undefined;
    contract.writeReport = ({ report }) => {
      const payload = report.rawReport.slice(REPORT_METADATA_HEADER_LENGTH);
      sent = decodeAbiParameters(parseAbiParameters("uint8, uint256[]"), bytesToHex(payload));
      return { txStatus: "TX_STATUS_SUCCESS" };
    };

    expect(onCronTrigger(runtime)).toBe("enviados 1");
    expect(requests[0].url).toContain("dateFrom=2026-12-22&dateTo=2026-12-29");
    expect(sent?.[0]).toBe(1);
    expect(sent?.[1].map(apiId)).toEqual([7]);
  });

  test("falla si la API responde con error", () => {
    const { runtime } = setup(429, {});
    expect(() => onCronTrigger(runtime)).toThrow("429");
  });

  test("falla si onReport revierte aunque la transacción salga bien", () => {
    const { runtime, contract } = setup(200, { matches: [match(7, 10)] });
    contract.writeReport = () => ({
      txStatus: "TX_STATUS_SUCCESS",
      receiverContractExecutionStatus: "RECEIVER_CONTRACT_EXECUTION_STATUS_REVERTED",
    });
    expect(() => onCronTrigger(runtime)).toThrow("no aceptó el informe");
  });
});
