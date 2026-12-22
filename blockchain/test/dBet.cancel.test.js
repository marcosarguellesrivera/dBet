const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  time,
  takeSnapshot,
} = require("@nomicfoundation/hardhat-network-helpers");

describe("Cancelaciones, reembolsos y bloqueo del forwarder - dBet", function () {
  let dBet;
  let owner, oracleForwarder, user1, user2, user3;
  let snapshot;

  const ONE_HOUR = 3600;
  const THREE_DAYS = 3 * 24 * 3600;
  const SEVEN_DAYS = 7 * 24 * 3600;
  const FORWARDER_ERROR = "Acceso denegado: Solo el Forwarder de CRE";

  // El reloj de Hardhat avanza en estos tests; se restaura al terminar para no afectar a dBet.test.js,
  // que calcula las horas de inicio con Date.now().
  before(async function () {
    snapshot = await takeSnapshot();
  });

  after(async function () {
    await snapshot.restore();
  });

  const injectMatch = async (apiMatchId, teamA, teamB, startTime) => {
    const packed =
      (BigInt(startTime) << 64n) |
      (BigInt(apiMatchId) << 32n) |
      (BigInt(teamA) << 16n) |
      BigInt(teamB);
    const encodedData = ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256[]"],
      [[packed]],
    );
    await dBet.connect(oracleForwarder).receiveMatches(encodedData);
  };

  let startTime;

  beforeEach(async function () {
    [owner, oracleForwarder, user1, user2, user3] = await ethers.getSigners();

    const DBetFactory = await ethers.getContractFactory("DBet");
    dBet = await DBetFactory.deploy();
    await dBet.waitForDeployment();
    await dBet.setKeystoneForwarder(oracleForwarder.address);

    startTime = (await time.latest()) + ONE_HOUR;
    await injectMatch(404, 3, 4, startTime);
  });

  describe("1. Cancelación por el oráculo", function () {
    it("Debería permitir al forwarder cancelar un partido no resuelto", async function () {
      await expect(dBet.connect(oracleForwarder).cancelMatch(1))
        .to.emit(dBet, "MatchCancelled")
        .withArgs(1);

      expect(await dBet.cancelled(1)).to.equal(true);
    });

    it("Debería revertir si otra dirección intenta cancelar", async function () {
      await expect(dBet.connect(user1).cancelMatch(1)).to.be.revertedWith(
        FORWARDER_ERROR,
      );
      await expect(dBet.connect(owner).cancelMatch(1)).to.be.revertedWith(
        FORWARDER_ERROR,
      );
    });

    it("Debería revertir si el partido no existe", async function () {
      await expect(
        dBet.connect(oracleForwarder).cancelMatch(99),
      ).to.be.revertedWith("Partido inexistente");
    });

    it("Debería revertir si el partido ya está cancelado", async function () {
      await dBet.connect(oracleForwarder).cancelMatch(1);
      await expect(
        dBet.connect(oracleForwarder).cancelMatch(1),
      ).to.be.revertedWith("El partido ya esta cancelado");
    });

    it("Debería revertir si el partido ya está resuelto", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });
      await dBet.connect(oracleForwarder).resolveMatch(1, 1);

      await expect(
        dBet.connect(oracleForwarder).cancelMatch(1),
      ).to.be.revertedWith("El partido ya se ha resuelto");
    });

    it("No debería aceptar apuestas en un partido cancelado", async function () {
      await dBet.connect(oracleForwarder).cancelMatch(1);

      await expect(
        dBet.connect(user1).bet(1, 1, { value: ethers.parseEther("0.1") }),
      ).to.be.revertedWith("El partido esta cancelado");
    });

    it("No debería permitir resolver un partido cancelado", async function () {
      await dBet.connect(oracleForwarder).cancelMatch(1);

      await expect(
        dBet.connect(oracleForwarder).resolveMatch(1, 1),
      ).to.be.revertedWith("El partido esta cancelado");
    });

    it("Debería devolver la apuesta íntegra a cada usuario", async function () {
      const amount1 = ethers.parseEther("1.0");
      const amount2 = ethers.parseEther("0.25");

      await dBet.connect(user1).bet(1, 1, { value: amount1 });
      await dBet.connect(user2).bet(1, 2, { value: amount2 });
      await dBet.connect(oracleForwarder).cancelMatch(1);

      await expect(dBet.connect(user1).refund(1))
        .to.emit(dBet, "BetRefunded")
        .withArgs(1, user1.address, amount1);
      await expect(dBet.connect(user2).refund(1)).to.changeEtherBalance(
        user2,
        amount2,
      );

      expect(await ethers.provider.getBalance(dBet.target)).to.equal(0n);
    });

    it("No debería permitir reembolsar dos veces", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });
      await dBet.connect(oracleForwarder).cancelMatch(1);
      await dBet.connect(user1).refund(1);

      await expect(dBet.connect(user1).refund(1)).to.be.revertedWith(
        "Recompensa ya reclamada",
      );
    });

    it("No debería reembolsar a quien no apostó", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });
      await dBet.connect(oracleForwarder).cancelMatch(1);

      await expect(dBet.connect(user3).refund(1)).to.be.revertedWith(
        "No se ha apostado a este partido",
      );
    });

    it("No debería reembolsar un partido que no está cancelado", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });

      await expect(dBet.connect(user1).refund(1)).to.be.revertedWith(
        "El partido no esta cancelado",
      );
    });

    it("claimReward no debería funcionar en un partido cancelado sin resolver", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });
      await dBet.connect(oracleForwarder).cancelMatch(1);

      await expect(dBet.connect(user1).claimReward(1)).to.be.revertedWith(
        "Partido sin resolver",
      );
    });
  });

  describe("2. Cancelación por falta de resultado (sin permisos)", function () {
    it("Debería revertir antes de que venza el plazo", async function () {
      await time.increaseTo(startTime + THREE_DAYS - 10);

      await expect(
        dBet.connect(user3).cancelUnresolvedMatch(1),
      ).to.be.revertedWith("Aun no ha vencido el plazo de resolucion");
    });

    it("Cualquiera debería poder cancelar cuando vence el plazo y los usuarios recuperan su dinero", async function () {
      const amount = ethers.parseEther("0.5");
      await dBet.connect(user1).bet(1, 1, { value: amount });
      await dBet.connect(user2).bet(1, 2, { value: amount });

      await time.increaseTo(startTime + THREE_DAYS + 1);

      await expect(dBet.connect(user3).cancelUnresolvedMatch(1))
        .to.emit(dBet, "MatchCancelled")
        .withArgs(1);

      await expect(dBet.connect(user1).refund(1)).to.changeEtherBalance(
        user1,
        amount,
      );
      await expect(dBet.connect(user2).refund(1)).to.changeEtherBalance(
        user2,
        amount,
      );
    });

    it("No debería poder cancelarse si el oráculo ya resolvió", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("0.1") });
      await dBet.connect(oracleForwarder).resolveMatch(1, 1);

      await time.increaseTo(startTime + THREE_DAYS + 1);

      await expect(
        dBet.connect(user3).cancelUnresolvedMatch(1),
      ).to.be.revertedWith("El partido ya se ha resuelto");
    });

    it("Debería revertir si el partido no existe", async function () {
      await expect(
        dBet.connect(user3).cancelUnresolvedMatch(99),
      ).to.be.revertedWith("Partido inexistente");
    });
  });

  describe("3. Nadie apostó al resultado ganador", function () {
    beforeEach(async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("1.0") });
      await dBet
        .connect(user2)
        .bet(1, 2, { value: ethers.parseEther("2.0") });
    });

    it("Debería cancelar el partido automáticamente al resolverlo", async function () {
      await expect(dBet.connect(oracleForwarder).resolveMatch(1, 3))
        .to.emit(dBet, "MatchResolved")
        .withArgs(1, 3)
        .and.to.emit(dBet, "MatchCancelled")
        .withArgs(1);

      expect(await dBet.cancelled(1)).to.equal(true);
    });

    it("Debería devolver las apuestas y dejar el contrato a cero", async function () {
      await dBet.connect(oracleForwarder).resolveMatch(1, 3);

      await expect(dBet.connect(user1).refund(1)).to.changeEtherBalance(
        user1,
        ethers.parseEther("1.0"),
      );
      await expect(dBet.connect(user2).refund(1)).to.changeEtherBalance(
        user2,
        ethers.parseEther("2.0"),
      );

      expect(await ethers.provider.getBalance(dBet.target)).to.equal(0n);
    });

    it("claimReward debería indicar que hay que usar refund", async function () {
      await dBet.connect(oracleForwarder).resolveMatch(1, 3);

      await expect(dBet.connect(user1).claimReward(1)).to.be.revertedWith(
        "Partido cancelado: usa refund",
      );
    });

    it("El dueño no debería poder barrer los fondos de un partido cancelado", async function () {
      await dBet.connect(oracleForwarder).resolveMatch(1, 3);
      await time.increase(SEVEN_DAYS + 1);

      await expect(dBet.connect(owner).sweepUnclaimedFunds(1)).to.be.revertedWith(
        "Partido cancelado",
      );
    });

    it("Los reembolsos deberían seguir disponibles pasado el plazo de reclamación", async function () {
      await dBet.connect(oracleForwarder).resolveMatch(1, 3);
      await time.increase(SEVEN_DAYS + 1);

      await expect(dBet.connect(user1).refund(1)).to.changeEtherBalance(
        user1,
        ethers.parseEther("1.0"),
      );
    });
  });

  describe("4. Partidos con ganador normal (sin regresiones)", function () {
    it("No debería cancelar el partido si alguien acertó", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("1.0") });
      await dBet
        .connect(user2)
        .bet(1, 2, { value: ethers.parseEther("1.0") });

      await dBet.connect(oracleForwarder).resolveMatch(1, 1);

      expect(await dBet.cancelled(1)).to.equal(false);
      await expect(dBet.connect(user1).claimReward(1)).to.changeEtherBalance(
        user1,
        ethers.parseEther("2.0"),
      );
      await expect(dBet.connect(user1).refund(1)).to.be.revertedWith(
        "El partido no esta cancelado",
      );
    });

    it("El dueño sigue pudiendo barrer premios no reclamados tras el plazo", async function () {
      await dBet
        .connect(user1)
        .bet(1, 1, { value: ethers.parseEther("1.0") });
      await dBet
        .connect(user2)
        .bet(1, 2, { value: ethers.parseEther("1.0") });
      await dBet.connect(oracleForwarder).resolveMatch(1, 1);

      await time.increase(SEVEN_DAYS + 1);

      await expect(dBet.connect(owner).sweepUnclaimedFunds(1))
        .to.emit(dBet, "FundsSwept")
        .withArgs(1, ethers.parseEther("2.0"));
    });

    it("resolveMatch debería revertir si el partido no existe", async function () {
      await expect(
        dBet.connect(oracleForwarder).resolveMatch(99, 1),
      ).to.be.revertedWith("Partido inexistente");
    });
  });

  describe("5. Bloqueo del forwarder", function () {
    it("Debería emitir un evento al cambiar el forwarder", async function () {
      await expect(dBet.setKeystoneForwarder(user3.address))
        .to.emit(dBet, "ForwarderUpdated")
        .withArgs(user3.address);
    });

    it("No debería aceptar la dirección cero", async function () {
      await expect(
        dBet.setKeystoneForwarder(ethers.ZeroAddress),
      ).to.be.revertedWith("Direccion invalida");
    });

    it("Solo el dueño puede bloquear el forwarder", async function () {
      await expect(dBet.connect(user1).lockForwarder()).to.be.revertedWith(
        "Only callable by owner",
      );
    });

    it("No se puede bloquear sin forwarder configurado", async function () {
      const DBetFactory = await ethers.getContractFactory("DBet");
      const fresh = await DBetFactory.deploy();
      await fresh.waitForDeployment();

      await expect(fresh.lockForwarder()).to.be.revertedWith(
        "Forwarder sin configurar",
      );
    });

    it("Tras bloquearlo, ni el dueño puede cambiarlo y el oráculo sigue funcionando", async function () {
      await expect(dBet.lockForwarder()).to.be.revertedWith(
        "Workflow owner sin configurar",
      );
      await dBet.setWorkflowOwner(user1.address);

      await expect(dBet.lockForwarder())
        .to.emit(dBet, "ForwarderLocked")
        .withArgs(oracleForwarder.address);

      expect(await dBet.forwarderLocked()).to.equal(true);

      await expect(dBet.setKeystoneForwarder(owner.address)).to.be.revertedWith(
        "Forwarder bloqueado",
      );

      await expect(dBet.connect(oracleForwarder).cancelMatch(1)).to.emit(
        dBet,
        "MatchCancelled",
      );
    });
  });
});
