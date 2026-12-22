const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  time,
  takeSnapshot,
} = require("@nomicfoundation/hardhat-network-helpers");

describe("Informes de Chainlink CRE (onReport) - dBet", function () {
  let dBet;
  let owner, forwarder, workflowOwner, user1, user2;
  let snapshot, startTime;

  const CREATE = 1;
  const SETTLE = 2;
  const AMOUNT = ethers.parseEther("1.0");

  // El reloj avanza en estos tests; se restaura para no afectar a dBet.test.js.
  before(async function () {
    snapshot = await takeSnapshot();
  });

  after(async function () {
    await snapshot.restore();
  });

  // Mismo formato que el KeystoneForwarder: id (32) | nombre (10) | dueño (20) | reportId (2)
  const metadata = (workflowOwnerAddress) =>
    ethers.solidityPacked(
      ["bytes32", "bytes10", "address", "bytes2"],
      [ethers.id("workflow"), "0x" + "61".repeat(10), workflowOwnerAddress, "0x0001"],
    );

  const encode = (action, items) =>
    ethers.AbiCoder.defaultAbiCoder().encode(["uint8", "uint256[]"], [action, items]);

  const packMatch = (apiMatchId, teamA, teamB, start) =>
    (BigInt(start) << 64n) | (BigInt(apiMatchId) << 32n) | (BigInt(teamA) << 16n) | BigInt(teamB);

  const packSettle = (matchId, outcome) => (BigInt(matchId) << 16n) | BigInt(outcome);

  const send = (action, items) =>
    dBet.connect(forwarder).onReport(metadata(workflowOwner.address), encode(action, items));

  beforeEach(async function () {
    [owner, forwarder, workflowOwner, user1, user2] = await ethers.getSigners();
    dBet = await (await ethers.getContractFactory("DBet")).deploy();
    await dBet.waitForDeployment();
    await dBet.setKeystoneForwarder(forwarder.address);
    await dBet.setWorkflowOwner(workflowOwner.address);
    startTime = (await time.latest()) + 3600;
  });

  describe("1. Quién puede informar", function () {
    it("Rechaza a quien no es el forwarder", async function () {
      await expect(
        dBet.connect(user1).onReport(metadata(workflowOwner.address), encode(CREATE, [])),
      ).to.be.revertedWith("Acceso denegado: Solo el Forwarder de CRE");
    });

    it("Rechaza el workflow de otra persona aunque llegue por el forwarder", async function () {
      await expect(
        dBet.connect(forwarder).onReport(metadata(user1.address), encode(CREATE, [])),
      ).to.be.revertedWith("Workflow no autorizado");
    });

    it("Rechaza todo mientras no se configure el dueño del workflow", async function () {
      const fresh = await (await ethers.getContractFactory("DBet")).deploy();
      await fresh.setKeystoneForwarder(forwarder.address);
      await expect(
        fresh.connect(forwarder).onReport(metadata(ethers.ZeroAddress), encode(CREATE, [])),
      ).to.be.revertedWith("Workflow no autorizado");
    });

    it("Rechaza metadatos incompletos y acciones desconocidas", async function () {
      await expect(
        dBet.connect(forwarder).onReport("0x1234", encode(CREATE, [])),
      ).to.be.revertedWith("Metadatos invalidos");
      await expect(send(9, [])).to.be.revertedWith("Accion desconocida");
    });

    it("Solo el dueño configura el workflow, y no tras bloquear", async function () {
      await expect(
        dBet.connect(user1).setWorkflowOwner(user1.address),
      ).to.be.revertedWith("Only callable by owner");
      await dBet.lockForwarder();
      await expect(dBet.setWorkflowOwner(user1.address)).to.be.revertedWith(
        "Forwarder bloqueado",
      );
    });

    it("Declara la interfaz que exige el forwarder (ERC165)", async function () {
      const onReport = dBet.interface.getFunction("onReport").selector;
      expect(await dBet.supportsInterface(onReport)).to.equal(true);
      expect(await dBet.supportsInterface("0x01ffc9a7")).to.equal(true);
      expect(await dBet.supportsInterface("0xffffffff")).to.equal(false);
    });
  });

  describe("2. Crear partidos", function () {
    it("Crea el lote y salta los que ya han empezado", async function () {
      const past = (await time.latest()) - 60;
      await send(CREATE, [
        packMatch(1, 10, 11, past),
        packMatch(2, 12, 13, startTime),
        packMatch(3, 14, 15, startTime),
      ]);

      expect(await dBet.matchCounter()).to.equal(2n);
      expect((await dBet.matches(1)).apiMatchId).to.equal(2n);
      expect((await dBet.matches(2)).apiMatchId).to.equal(3n);
    });

    it("Recibir el mismo informe dos veces no duplica partidos", async function () {
      await send(CREATE, [packMatch(2, 12, 13, startTime)]);
      await send(CREATE, [packMatch(2, 12, 13, startTime)]);
      expect(await dBet.matchCounter()).to.equal(1n);
    });
  });

  describe("3. Resolver y cancelar", function () {
    beforeEach(async function () {
      await send(CREATE, [
        packMatch(101, 10, 11, startTime),
        packMatch(102, 12, 13, startTime),
        packMatch(103, 14, 15, startTime + 7200),
      ]);
      await dBet.connect(user1).bet(1, 1, { value: AMOUNT });
      await dBet.connect(user2).bet(1, 2, { value: AMOUNT });
      await dBet.connect(user1).bet(2, 1, { value: AMOUNT });
    });

    it("Resuelve uno y cancela otro en el mismo informe", async function () {
      await time.increaseTo(startTime + 1);
      await send(SETTLE, [packSettle(1, 2), packSettle(2, 0)]);

      await expect(dBet.connect(user2).claimReward(1)).to.changeEtherBalance(
        user2,
        AMOUNT * 2n,
      );
      await expect(dBet.connect(user1).refund(2)).to.changeEtherBalance(user1, AMOUNT);
    });

    it("Un elemento inválido o ya cerrado no bloquea al resto", async function () {
      await time.increaseTo(startTime + 1);
      await send(SETTLE, [packSettle(1, 1)]);
      await send(SETTLE, [
        packSettle(1, 2), // ya resuelto: el resultado no cambia
        packSettle(0, 1),
        packSettle(99, 1),
        packSettle(3, 7),
        packSettle(2, 1),
      ]);

      expect((await dBet.matches(1)).winningTeam).to.equal(1n);
      expect((await dBet.matches(2)).isResolved).to.equal(true);
      expect((await dBet.matches(3)).isResolved).to.equal(false);
    });

    it("Permite ampliar la apuesta al mismo resultado y reparte según el total", async function () {
      await dBet.connect(user1).bet(1, 1, { value: AMOUNT });

      const bet = await dBet.userBets(1, user1.address);
      expect(bet.amount).to.equal(AMOUNT * 2n);
      expect(bet.selectedTeam).to.equal(1n);
      expect((await dBet.getMatches(1, 1, user1.address))[0].pools[1]).to.equal(AMOUNT * 2n);

      await send(SETTLE, [packSettle(1, 1)]);
      await expect(dBet.connect(user1).claimReward(1)).to.changeEtherBalance(user1, AMOUNT * 3n);
      expect(await ethers.provider.getBalance(dBet.target)).to.equal(AMOUNT); // la apuesta del partido 2
    });

    it("Reembolsa también lo ampliado", async function () {
      await dBet.connect(user1).bet(2, 1, { value: AMOUNT });
      await send(SETTLE, [packSettle(2, 0)]);
      await expect(dBet.connect(user1).refund(2)).to.changeEtherBalance(user1, AMOUNT * 2n);
    });

    it("claimAll cobra premios y reembolsos juntos, sin pagar nada dos veces", async function () {
      await send(SETTLE, [packSettle(1, 1), packSettle(2, 0)]);

      // Repetidos, sin apuesta e inexistentes se saltan
      const claim = dBet.connect(user1).claimAll([1, 2, 1, 2, 3, 99]);
      await expect(claim).to.changeEtherBalance(user1, AMOUNT * 3n);
      await expect(claim).to.emit(dBet, "RewardClaimed").withArgs(1, user1.address, AMOUNT * 2n);
      await expect(claim).to.emit(dBet, "BetRefunded").withArgs(2, user1.address, AMOUNT);
      expect(await ethers.provider.getBalance(dBet.target)).to.equal(0n);

      await expect(dBet.connect(user1).claimAll([1, 2])).to.be.revertedWith(
        "No tienes nada que cobrar",
      );
      await expect(dBet.connect(user1).claimReward(1)).to.be.revertedWith(
        "Recompensa ya reclamada",
      );
      // user2 perdió el partido 1
      await expect(dBet.connect(user2).claimAll([1])).to.be.revertedWith(
        "No tienes nada que cobrar",
      );
    });

    it("claimAll respeta el plazo de los premios, pero no caduca los reembolsos", async function () {
      await send(SETTLE, [packSettle(1, 1), packSettle(2, 0)]);
      await time.increase(7 * 24 * 3600 + 1);
      await dBet.sweepUnclaimedFunds(1);

      await expect(dBet.connect(user1).claimAll([1, 2])).to.changeEtherBalance(user1, AMOUNT);
      expect(await ethers.provider.getBalance(dBet.target)).to.equal(0n);
    });

    it("getMatches devuelve botes, estado y la apuesta del usuario, por páginas", async function () {
      const all = await dBet.getMatches(1, 100, user2.address);
      expect(all.map((m) => m.id)).to.deep.equal([1n, 2n, 3n]);
      expect(all[0].pools).to.deep.equal([0n, AMOUNT, AMOUNT, 0n]);
      expect(all[0].betAmount).to.equal(AMOUNT);
      expect(all[0].selectedTeam).to.equal(2n);
      expect(all[1].betAmount).to.equal(0n);

      const page = await dBet.getMatches(3, 1, ethers.ZeroAddress);
      expect(page.map((m) => m.id)).to.deep.equal([3n]);
      expect(await dBet.getMatches(4, 10, ethers.ZeroAddress)).to.deep.equal([]);
      expect(await dBet.getMatches(0, 10, ethers.ZeroAddress)).to.deep.equal([]);

      await time.increaseTo(startTime + 1);
      await send(SETTLE, [packSettle(1, 2), packSettle(2, 0)]);
      const settled = await dBet.getMatches(1, 2, user1.address);
      expect(settled[0].isResolved).to.equal(true);
      expect(settled[0].winningTeam).to.equal(2n);
      expect(settled[1].isCancelled).to.equal(true);
    });

    it("getPendingMatches devuelve solo los empezados y sin cerrar", async function () {
      expect((await dBet.getPendingMatches(20)).ids).to.deep.equal([]);

      await time.increaseTo(startTime + 1);
      const pending = await dBet.getPendingMatches(20);
      expect(pending.ids).to.deep.equal([1n, 2n]);
      expect(pending.apiMatchIds).to.deep.equal([101n, 102n]);
      expect(pending.startTimes).to.deep.equal([BigInt(startTime), BigInt(startTime)]);
      expect((await dBet.getPendingMatches(1)).ids).to.deep.equal([1n]);

      await send(SETTLE, [packSettle(1, 0)]);
      expect((await dBet.getPendingMatches(20)).ids).to.deep.equal([2n]);
    });
  });
});
