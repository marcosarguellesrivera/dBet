"use client";
import { useState, useEffect, useRef } from "react";
import { Contract, ethers } from "ethers";
import detectEthereumProvider from "@metamask/detect-provider";
import { decodeError } from "@ubiquity-os/ethers-decode-error";
import DBetManifest from "../contracts/DBet.json";
import { getLocalTeamInfo } from "../utils/teamMapper";

const CONTRACT_ADDRESS = process.env.NEXT_PUBLIC_CONTRACT_ADDRESS;

// Igual que RESOLUTION_TIMEOUT en dBet.sol: pasado este tiempo desde el inicio
// sin resultado, cualquiera puede cancelar el partido.
const RESOLUTION_TIMEOUT = 3 * 24 * 60 * 60;

// Igual que CLAIM_DEADLINE en dBet.sol: plazo para reclamar un premio.
const CLAIM_DEADLINE = 7 * 24 * 60 * 60;

// Nodo público para ver los partidos sin tener MetaMask.
const RPC_URL =
  process.env.NEXT_PUBLIC_RPC_URL ||
  "https://ethereum-sepolia-rpc.publicnode.com";
const RPC_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID || 11155111);
const PAGE_SIZE = 100;

const getReadContract = () =>
  CONTRACT_ADDRESS
    ? new Contract(
        CONTRACT_ADDRESS,
        DBetManifest.abi,
        new ethers.providers.StaticJsonRpcProvider(RPC_URL, RPC_CHAIN_ID),
      )
    : null;

const toEther = (value) => Number(ethers.utils.formatEther(value));

const toUserBet = (amount, selectedTeam, hasClaimed) =>
  amount.gt(0)
    ? {
        amount: ethers.utils.formatEther(amount),
        selectedTeam: Number(selectedTeam),
        hasClaimed,
      }
    : null;

const loadMatches = async (contract, totalMatches, userAccount) => {
  const loaded = [];
  for (let from = 1; from <= totalMatches; from += PAGE_SIZE) {
    const page = await contract.getMatches(
      from,
      PAGE_SIZE,
      userAccount || ethers.constants.AddressZero,
    );
    for (const match of page) {
      loaded.push({
        id: Number(match.id),
        teamA: Number(match.teamA),
        teamB: Number(match.teamB),
        isResolved: match.isResolved,
        isCancelled: match.isCancelled,
        canBeCancelled: true,
        winningTeam: Number(match.winningTeam),
        startTime: Number(match.startTime),
        endTime: Number(match.endTime),
        pools: match.pools.map(toEther),
        userBet: toUserBet(
          match.betAmount,
          match.selectedTeam,
          match.hasClaimed,
        ),
      });
    }
  }
  return loaded;
};

const loadLegacyMatches = async (contract, totalMatches, userAccount) => {
  const loaded = [];
  for (let i = 1; i <= totalMatches; i++) {
    const match = await contract.matches(i);
    const bet = userAccount ? await contract.userBets(i, userAccount) : null;
    loaded.push({
      id: i,
      teamA: Number(match.teamA),
      teamB: Number(match.teamB),
      isResolved: match.isResolved,
      isCancelled: false,
      canBeCancelled: false,
      winningTeam: Number(match.winningTeam),
      startTime: Number(match.startTime),
      endTime: Number(match.endTime),
      pools: null,
      userBet: bet && toUserBet(bet.amount, bet.selectedTeam, bet.hasClaimed),
    });
  }
  return loaded;
};

const claimDeadline = (match) => match.endTime + CLAIM_DEADLINE;

const hasWon = (match) =>
  match.isResolved &&
  !match.isCancelled &&
  match.userBet?.selectedTeam === match.winningTeam;

const isCollectable = (match) =>
  Boolean(match.userBet) &&
  !match.userBet.hasClaimed &&
  (match.isCancelled ||
    (hasWon(match) && Date.now() / 1000 <= claimDeadline(match)));

const collectableAmount = (match) => {
  const stake = Number(match.userBet.amount);
  if (match.isCancelled) return stake;
  const totalPool = match.pools.reduce((sum, pool) => sum + pool, 0);
  return (stake * totalPool) / match.pools[match.winningTeam];
};

const formatDeadline = (seconds) =>
  new Date(seconds * 1000).toLocaleString("es-ES", {
    dateStyle: "long",
    timeStyle: "short",
  });

const formatAmount = (value, decimals = 4) =>
  value.toLocaleString("es-ES", { maximumFractionDigits: decimals });

export default function Home() {
  const contractRef = useRef(null);
  const signerRef = useRef(null);

  const [errorMessage, setErrorMessage] = useState("");
  const [account, setAccount] = useState("");
  const [matches, setMatches] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchedTeams, setFetchedTeams] = useState({});
  const [selectedMatch, setSelectedMatch] = useState(null);
  const [betAmount, setBetAmount] = useState("");
  const [selectedTeam, setSelectedTeam] = useState("1"); // 1: Local, 2: Visitante, 3: Empate

  const [activeTab, setActiveTab] = useState("all");

  const formatDateString = (date) => {
    const d = date.getDate().toString().padStart(2, "0");
    const m = (date.getMonth() + 1).toString().padStart(2, "0");
    const y = date.getFullYear();
    return `${d}/${m}/${y}`;
  };

  const toInputFormat = (dateStr) => {
    if (!dateStr || dateStr === "all") return "";
    const [d, m, y] = dateStr.split("/");
    return `${y}-${m}-${d}`;
  };

  const fromInputFormat = (dateStr) => {
    if (!dateStr) return "";
    const [y, m, d] = dateStr.split("-");
    return `${d}/${m}/${y}`;
  };

  const parseDateString = (dateStr) => {
    const [d, m, y] = dateStr.split("/");
    return new Date(y, m - 1, d).getTime();
  };

  const [selectedDateFilter, setSelectedDateFilter] = useState(() =>
    formatDateString(new Date()),
  );

  useEffect(() => {
    if (matches.length > 0) {
      resolveMissingTeams();
    }
  }, [matches]);

  useEffect(() => {
    if (selectedMatch) {
      const currentMatchData = matches.find((m) => m.id === selectedMatch.id);
      if (currentMatchData?.userBet) {
        setSelectedTeam(currentMatchData.userBet.selectedTeam.toString());
      } else {
        setSelectedTeam("1");
      }
    }
  }, [selectedMatch, matches]);

  const resolveMissingTeams = async () => {
    const newTeamsCache = { ...fetchedTeams };
    let updated = false;

    for (const match of matches) {
      const teamsToCheck = [match.teamA, match.teamB];

      for (const teamId of teamsToCheck) {
        if (getLocalTeamInfo(teamId)) continue;
        if (newTeamsCache[teamId]) continue;

        try {
          const res = await fetch(`/api/team?id=${teamId}`);
          if (res.ok) {
            const data = await res.json();
            newTeamsCache[teamId] = data;
            updated = true;
          }
        } catch (err) {
          console.error("Error al obtener equipo de la API:", err);
        }
      }
    }

    if (updated) {
      setFetchedTeams(newTeamsCache);
    }
  };

  const displayTeam = (id) => {
    const localTeam = getLocalTeamInfo(id);
    if (localTeam) return localTeam;
    if (fetchedTeams[id]) return fetchedTeams[id];
    return { name: `Equipo ${id}`, crest: null };
  };

  const handleCrestError = (e) => {
    e.target.style.display = "none";
  };

  const configureBlockchain = async () => {
    try {
      const rawProvider = await detectEthereumProvider();
      if (!rawProvider) {
        setErrorMessage("Por favor, instala y conecta MetaMask.");
        return;
      }
      if (!CONTRACT_ADDRESS) {
        console.error(
          "Falta NEXT_PUBLIC_CONTRACT_ADDRESS en frontend/.env.local",
        );
        setErrorMessage("La dirección del contrato no está configurada.");
        return;
      }
      try {
        const sepoliaChainId = "0xaa36a7";
        await rawProvider.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: sepoliaChainId }],
        });
      } catch (switchError) {
        console.error("El usuario no cambió a Sepolia:", switchError);
        setErrorMessage("Debes cambiar a la red Sepolia para usar esta DApp.");
        return;
      }

      const provider = new ethers.providers.Web3Provider(rawProvider);
      const accounts = await provider.send("eth_requestAccounts", []);
      setAccount(accounts[0]);

      const signer = await provider.getSigner();
      signerRef.current = signer;

      contractRef.current = new Contract(
        CONTRACT_ADDRESS,
        DBetManifest.abi,
        signer,
      );

      await fetchMatches(accounts[0]);
    } catch (error) {
      console.error("Error conectando MetaMask:", error);
      setErrorMessage("Por favor, instala y conecta MetaMask.");
    }
  };

  const fetchMatches = async (userAccount = account) => {
    try {
      const contract = contractRef.current ?? getReadContract();
      if (!contract) return;
      const totalMatches = Number(await contract.matchCounter());

      try {
        setMatches(await loadMatches(contract, totalMatches, userAccount));
      } catch (error) {
        // El contrato desplegado antes de getMatches() se lee partido a partido.
        if (error?.code !== "CALL_EXCEPTION") throw error;
        setMatches(await loadLegacyMatches(contract, totalMatches, userAccount));
      }
    } catch (error) {
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al obtener partidos");
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    const start = async () => {
      // Solo se conecta sola si el usuario ya dio permiso antes; si no, se
      // muestran los partidos y la wallet se pide al pulsar el botón.
      const accounts = await window.ethereum
        ?.request({ method: "eth_accounts" })
        .catch(() => []);
      if (accounts?.length > 0) {
        await configureBlockchain();
      }
      if (!contractRef.current) {
        await fetchMatches("");
      }
    };
    start();
  }, []);

  const placeBet = async () => {
    if (!selectedMatch) return;
    try {
      setErrorMessage("");
      const parsedAmount = ethers.utils.parseEther(betAmount.toString());
      const tx = await contractRef.current.bet(
        selectedMatch.id,
        parseInt(selectedTeam),
        { value: parsedAmount },
      );
      await tx.wait();
      setBetAmount("");
      await fetchMatches();
    } catch (error) {
      if (error?.message?.includes("insufficient funds")) {
        setErrorMessage("Saldo insuficiente en tu wallet.");
        return;
      }
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al realizar la apuesta");
    }
  };

  const claimReward = async () => {
    if (!selectedMatch) return;
    try {
      setErrorMessage("");
      const tx = await contractRef.current.claimReward(selectedMatch.id);
      await tx.wait();
      alert("¡Premio reclamado!");
      await fetchMatches();
    } catch (error) {
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al reclamar las ganancias");
    }
  };

  const claimAll = async (matchIds) => {
    try {
      setErrorMessage("");
      const tx = await contractRef.current.claimAll(matchIds);
      await tx.wait();
      await fetchMatches();
    } catch (error) {
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al cobrar");
    }
  };

  const refundBet = async () => {
    if (!selectedMatch) return;
    try {
      setErrorMessage("");
      const tx = await contractRef.current.refund(selectedMatch.id);
      await tx.wait();
      alert("¡Apuesta reembolsada!");
      await fetchMatches();
    } catch (error) {
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al recuperar la apuesta");
    }
  };

  const cancelUnresolvedMatch = async () => {
    if (!selectedMatch) return;
    try {
      setErrorMessage("");
      const tx = await contractRef.current.cancelUnresolvedMatch(
        selectedMatch.id,
      );
      await tx.wait();
      await fetchMatches();
    } catch (error) {
      let decoded = decodeError(error);
      setErrorMessage(decoded.error || "Error al cancelar el partido");
    }
  };

  const todayStr = formatDateString(new Date());
  const todayTime = new Date(new Date().setHours(0, 0, 0, 0)).getTime();

  let allDates = [
    ...new Set(
      matches.map((match) =>
        formatDateString(new Date(match.startTime * 1000)),
      ),
    ),
  ];

  if (!allDates.includes(todayStr)) allDates.push(todayStr);
  if (selectedDateFilter !== "all" && !allDates.includes(selectedDateFilter)) {
    allDates.push(selectedDateFilter);
  }

  allDates.sort((a, b) => parseDateString(a) - parseDateString(b));

  const referenceTime =
    selectedDateFilter === "all"
      ? todayTime
      : parseDateString(selectedDateFilter);

  const futureOrToday = allDates.filter(
    (d) => parseDateString(d) >= referenceTime,
  );
  const past = allDates.filter((d) => parseDateString(d) < referenceTime);

  let navDates = futureOrToday.slice(0, 5);

  if (navDates.length < 5 && past.length > 0) {
    const needed = 5 - navDates.length;
    const pastToInclude = past.slice(-needed);
    navDates = [...pastToInclude, ...navDates].sort(
      (a, b) => parseDateString(a) - parseDateString(b),
    );
  }

  let filteredMatches = matches;

  if (activeTab === "my-bets") {
    filteredMatches = filteredMatches.filter((match) => match.userBet !== null);
  }

  if (selectedDateFilter !== "all") {
    filteredMatches = filteredMatches.filter((match) => {
      const matchDateStr = formatDateString(new Date(match.startTime * 1000));
      return matchDateStr === selectedDateFilter;
    });
  }

  // El contrato anterior no tiene claimAll() ni devuelve los botes.
  const collectable = matches.filter(
    (match) => match.pools && isCollectable(match),
  );
  const collectableTotal = collectable.reduce(
    (sum, match) => sum + collectableAmount(match),
    0,
  );
  const nextDeadline = Math.min(
    ...collectable.filter(hasWon).map(claimDeadline),
  );

  const totalMyBets = matches.filter((match) => match.userBet !== null).length;

  return (
    <>
      <header className="top-nav">
        <div className="container top-nav-inner">
          <div className="brand">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="brand-logo" src="/logo.svg" alt="" aria-hidden="true" />
            DBet
          </div>
          {!account ? (
            <button className="btn btn-sm" onClick={configureBlockchain}>
              Conectar MetaMask
            </button>
          ) : (
            <div className="wallet-badge">
              <span className="wallet-dot" aria-hidden="true" />
              {account.substring(0, 6)}...{account.substring(38)}
            </div>
          )}
        </div>
      </header>

      {errorMessage && (
        <div className="modal-backdrop" role="alertdialog" aria-modal="true">
          <div className="modal">
            <div className="modal-stripe" />
            <div className="modal-body">
              <span className="label-uppercase modal-eyebrow">Error</span>
              <h3 className="modal-title">Algo ha fallado</h3>
              <p className="modal-text">{errorMessage}</p>
              <button
                className="btn btn-solid btn-block"
                onClick={() => setErrorMessage("")}
              >
                Entendido
              </button>
            </div>
          </div>
        </div>
      )}

      <main className="container">
        <section className="hero">
          <p className="label-uppercase hero-eyebrow">
            Apuestas de fútbol · Sepolia
          </p>
          <h1 className="hero-title">Apuesta. Sin intermediarios.</h1>
          <p className="hero-lead">
            Elige partido, pronostica el resultado y deja que el contrato
            liquide. Resultados verificados por oráculo, premios directos a tu
            wallet.
          </p>
        </section>

        <div className="stripe" aria-hidden="true" />

        <section className="board">
          <div className="tabs" role="tablist">
            <button
              role="tab"
              aria-selected={activeTab === "all"}
              className={`tab label-uppercase ${activeTab === "all" ? "active" : ""}`}
              onClick={() => setActiveTab("all")}
            >
              Cartelera
            </button>
            <button
              role="tab"
              aria-selected={activeTab === "my-bets"}
              className={`tab label-uppercase ${activeTab === "my-bets" ? "active" : ""}`}
              disabled={!account}
              onClick={() => {
                if (account) setActiveTab("my-bets");
              }}
            >
              Mis Apuestas
              <span className="tab-count">{totalMyBets}</span>
            </button>
          </div>

          {activeTab === "my-bets" && collectable.length > 0 && (
            <div className="collect">
              <div>
                <p className="collect-total">
                  Tienes {formatAmount(collectableTotal)} ETH por cobrar
                </p>
                <p className="caption">
                  {collectable.length === 1
                    ? "De 1 partido."
                    : `De ${collectable.length} partidos.`}
                  {Number.isFinite(nextDeadline) &&
                    ` Reclama antes del ${formatDeadline(nextDeadline)}.`}
                </p>
              </div>
              <button
                className="btn btn-solid"
                onClick={() => claimAll(collectable.map((match) => match.id))}
              >
                Cobrar todo
              </button>
            </div>
          )}

          {matches.length > 0 && (
            <div className="date-nav">
              <button
                className={`date-chip ${selectedDateFilter === "all" ? "active" : ""}`}
                onClick={() => setSelectedDateFilter("all")}
              >
                Todos
              </button>

              {navDates.map((dateStr, index) => (
                <button
                  key={index}
                  className={`date-chip ${selectedDateFilter === dateStr ? "active" : ""}`}
                  onClick={() => setSelectedDateFilter(dateStr)}
                >
                  {dateStr === todayStr ? "Hoy" : dateStr}
                </button>
              ))}

              <div className="date-picker">
                <input
                  type="date"
                  className="text-input compact"
                  aria-label="Elegir fecha"
                  value={
                    selectedDateFilter !== "all"
                      ? toInputFormat(selectedDateFilter)
                      : ""
                  }
                  onChange={(e) => {
                    if (e.target.value) {
                      setSelectedDateFilter(fromInputFormat(e.target.value));
                    }
                  }}
                />
              </div>
            </div>
          )}

          {isLoading ? (
            <p className="empty-state" role="status">
              Cargando partidos…
            </p>
          ) : filteredMatches.length === 0 ? (
            <p className="empty-state">
              {activeTab === "my-bets"
                ? "No tienes ninguna apuesta registrada para los filtros seleccionados."
                : `No hay partidos disponibles para el día ${selectedDateFilter === "all" ? "seleccionado" : selectedDateFilter}.`}
            </p>
          ) : (
            <ul className="match-list">
              {filteredMatches.map((match) => {
                const currentTime = Math.floor(Date.now() / 1000);
                const hasStarted = currentTime >= match.startTime;

                let statusText = "Abierto";
                let statusClass = "status-open";

                const resolutionExpired =
                  match.canBeCancelled &&
                  !match.isResolved &&
                  !match.isCancelled &&
                  currentTime > match.startTime + RESOLUTION_TIMEOUT;

                if (match.isCancelled) {
                  statusText = "Cancelado";
                  statusClass = "status-cancelled";
                } else if (match.isResolved) {
                  statusText = "Finalizado";
                  statusClass = "status-resolved";
                } else if (resolutionExpired) {
                  statusText = "Sin resultado";
                  statusClass = "status-cancelled";
                } else if (hasStarted) {
                  statusText = "En juego";
                  statusClass = "status-playing";
                }

                const infoA = displayTeam(match.teamA);
                const infoB = displayTeam(match.teamB);
                const timeString = new Date(
                  match.startTime * 1000,
                ).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

                const isThisCardSelected = selectedMatch?.id === match.id;

                const pickOptions = [
                  { value: "1", key: "Local", label: infoA.name },
                  { value: "3", key: "Empate", label: "X" },
                  { value: "2", key: "Visitante", label: infoB.name },
                ];

                const totalPool = match.pools
                  ? match.pools.reduce((sum, pool) => sum + pool, 0)
                  : 0;
                const stake = Number(betAmount);
                const chosenPool = match.pools?.[Number(selectedTeam)] ?? 0;
                const totalStake = Number(match.userBet?.amount ?? 0) + stake;
                const estimatedReward =
                  match.pools && stake > 0
                    ? (totalStake * (totalPool + stake)) / (chosenPool + stake)
                    : null;

                const canRefund = match.isCancelled && isCollectable(match);
                const canClaim = !match.isCancelled && isCollectable(match);
                const claimExpired =
                  hasWon(match) && !match.userBet.hasClaimed && !canClaim;

                return (
                  <li
                    key={match.id}
                    className={`match-item ${isThisCardSelected ? "selected" : ""}`}
                    onClick={() => {
                      if (isThisCardSelected) {
                        setSelectedMatch(null);
                      } else {
                        setSelectedMatch(match);
                      }
                    }}
                  >
                    <div className="match-summary">
                      <div className="match-meta">
                        <div className="match-meta-left">
                          <span className="match-time">{timeString}</span>
                          <span className="caption">#{match.id}</span>
                        </div>
                        <div className="match-badges">
                          {match.userBet && (
                            <span className="badge badge-bet">Apostado</span>
                          )}
                          <span className={`badge ${statusClass}`}>
                            {statusText}
                          </span>
                        </div>
                      </div>

                      <div className="match-teams">
                        <div className="team home">
                          <span className="team-name">{infoA.name}</span>
                          {infoA.crest && (
                            <img
                              className="team-crest"
                              src={infoA.crest}
                              alt={infoA.name}
                              width="36"
                              height="36"
                              onError={handleCrestError}
                            />
                          )}
                        </div>

                        <div className="versus">VS</div>

                        <div className="team away">
                          {infoB.crest && (
                            <img
                              className="team-crest"
                              src={infoB.crest}
                              alt={infoB.name}
                              width="36"
                              height="36"
                              onError={handleCrestError}
                            />
                          )}
                          <span className="team-name">{infoB.name}</span>
                        </div>
                      </div>
                    </div>

                    {isThisCardSelected && (
                      <div
                        className="bet-panel"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {match.userBet && (
                          <div className="callout">
                            <span className="label-uppercase">
                              Tu apuesta registrada
                            </span>
                            Has apostado{" "}
                            <strong>{match.userBet.amount} ETH</strong> al
                            pronóstico de{" "}
                            <strong>
                              {match.userBet.selectedTeam === 1 && infoA.name}
                              {match.userBet.selectedTeam === 2 && infoB.name}
                              {match.userBet.selectedTeam === 3 && "Empate (X)"}
                            </strong>
                            .
                            {match.userBet.hasClaimed && (
                              <span className="caption callout-note">
                                {match.isCancelled
                                  ? "Ya has recuperado el importe de esta apuesta."
                                  : "El premio de esta apuesta ya ha sido retirado."}
                              </span>
                            )}
                          </div>
                        )}

                        {match.isResolved && match.winningTeam !== 0 && (
                          <div className="result-cell">
                            <span className="result-value">
                              {match.winningTeam === 3
                                ? "Empate"
                                : match.winningTeam === 1
                                  ? infoA.name
                                  : infoB.name}
                            </span>
                            <span className="label-uppercase caption">
                              Resultado oficial
                            </span>
                          </div>
                        )}

                        {match.pools && !match.isCancelled && (
                          <dl className="pot">
                            <div className="pot-cell">
                              <dt className="label-uppercase">Bote</dt>
                              <dd>{formatAmount(totalPool)} ETH</dd>
                            </div>
                            {pickOptions.map((option) => {
                              const pool = match.pools[Number(option.value)];
                              return (
                                <div className="pot-cell" key={option.value}>
                                  <dt className="label-uppercase">
                                    {option.key}
                                  </dt>
                                  <dd>
                                    {pool > 0
                                      ? `×${formatAmount(totalPool / pool, 2)}`
                                      : "Sin apuestas"}
                                  </dd>
                                </div>
                              );
                            })}
                          </dl>
                        )}

                        {match.isCancelled ? (
                          <>
                            <p className="claim-text">
                              {match.isResolved
                                ? "Nadie acertó el resultado, así que el partido se ha anulado."
                                : "El partido se ha cancelado."}{" "}
                              {canRefund
                                ? "Puedes recuperar tu apuesta íntegra."
                                : !match.userBet &&
                                  "Quien apostó puede recuperar su importe."}
                            </p>
                            {match.userBet && (
                              <button
                                className="btn btn-solid btn-block"
                                onClick={refundBet}
                                disabled={!canRefund}
                              >
                                {canRefund
                                  ? "Recuperar Apuesta"
                                  : "Apuesta Recuperada"}
                              </button>
                            )}
                          </>
                        ) : resolutionExpired ? (
                          <>
                            <p className="claim-text">
                              El oráculo no ha publicado el resultado en 3
                              días. Cualquiera puede cancelar el partido para
                              que se devuelvan todas las apuestas.
                            </p>
                            <button
                              className="btn btn-solid btn-block"
                              onClick={cancelUnresolvedMatch}
                              disabled={!account}
                            >
                              Cancelar Partido
                            </button>
                          </>
                        ) : !match.isResolved && hasStarted ? (
                          <p className="claim-text">
                            El partido ya ha empezado y no admite apuestas. El
                            resultado se publicará cuando termine.
                          </p>
                        ) : !match.isResolved && match.userBet && !match.pools ? (
                          <p className="claim-text">
                            Solo se admite una apuesta por partido. Podrás
                            reclamar el premio cuando se publique el resultado.
                          </p>
                        ) : !match.isResolved ? (
                          <>
                            <div>
                              <p className="label-uppercase step-label">
                                <span className="step-index">01</span>
                                {match.userBet
                                  ? "Tu pronóstico"
                                  : "Selecciona tu pronóstico"}
                              </p>
                              <div className="pick-grid" role="radiogroup">
                                {pickOptions.map((option) => (
                                  <label
                                    key={option.value}
                                    className={`pick ${selectedTeam === option.value ? "active" : ""} ${match.userBet && selectedTeam !== option.value ? "disabled" : ""}`}
                                  >
                                    <input
                                      type="radio"
                                      name="betSelection"
                                      value={option.value}
                                      checked={selectedTeam === option.value}
                                      disabled={Boolean(match.userBet)}
                                      onChange={(e) =>
                                        setSelectedTeam(e.target.value)
                                      }
                                    />
                                    <span className="label-uppercase pick-key">
                                      {option.key}
                                    </span>
                                    <span className="pick-value">
                                      {option.label}
                                    </span>
                                  </label>
                                ))}
                              </div>
                            </div>

                            <div>
                              <label
                                htmlFor={`bet-amount-${match.id}`}
                                className="label-uppercase step-label"
                              >
                                <span className="step-index">02</span>
                                {match.userBet
                                  ? "Importe a añadir"
                                  : "Importe a apostar"}
                              </label>
                              <div className="amount-field">
                                <input
                                  id={`bet-amount-${match.id}`}
                                  className="text-input"
                                  type="number"
                                  step="0.001"
                                  min="0.01"
                                  inputMode="decimal"
                                  placeholder="0.05"
                                  value={betAmount}
                                  onChange={(e) => setBetAmount(e.target.value)}
                                />
                                <span className="label-uppercase amount-unit">
                                  ETH
                                </span>
                              </div>
                              {estimatedReward !== null && (
                                <p className="caption estimate">
                                  Si aciertas cobrarías unos{" "}
                                  {formatAmount(estimatedReward)} ETH
                                  {match.userBet && " en total"}. Cambia
                                  con cada nueva apuesta.
                                </p>
                              )}
                            </div>

                            {account ? (
                              <button
                                className="btn btn-solid btn-block"
                                onClick={placeBet}
                                disabled={!betAmount || Number(betAmount) <= 0}
                              >
                                {match.userBet
                                  ? "Ampliar Apuesta"
                                  : "Confirmar Apuesta"}
                              </button>
                            ) : (
                              <button
                                className="btn btn-solid btn-block"
                                onClick={configureBlockchain}
                              >
                                Conecta MetaMask para apostar
                              </button>
                            )}
                          </>
                        ) : (
                          <>
                            <p className="claim-text">
                              {canClaim
                                ? `¡Has ganado la apuesta! Tienes hasta el ${formatDeadline(claimDeadline(match))} para reclamar el premio; después lo pierdes.`
                                : claimExpired
                                  ? `Habías ganado, pero el plazo para reclamar terminó el ${formatDeadline(claimDeadline(match))}.`
                                  : "El partido ha finalizado. Comprueba si has ganado."}
                            </p>
                            <button
                              className="btn btn-solid btn-block"
                              onClick={claimReward}
                              disabled={!canClaim}
                            >
                              {match.userBet?.hasClaimed
                                ? "Premio ya Retirado"
                                : "Reclamar Premio"}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>

      <footer className="footer">
        <div className="container footer-inner">
          <span className="brand">
            <span className="stripe stripe-mini" aria-hidden="true" />
            DBet
          </span>
          <span className="caption">
            Apuestas descentralizadas en Ethereum Sepolia. Juega con
            responsabilidad.
          </span>
        </div>
      </footer>
    </>
  );
}
