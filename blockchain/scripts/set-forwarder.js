const hre = require("hardhat");
require("dotenv").config();

async function main() {
  const contractAddress = process.env.CONTRACT_ADDRESS;

  // Dirección con la que se despliegan los workflows de CRE. El forwarder es
  // compartido, así que el contrato solo acepta informes de este dueño.
  const workflowOwner = process.env.CRE_WORKFLOW_OWNER;
  if (!contractAddress || !hre.ethers.isAddress(workflowOwner)) {
    throw new Error("Faltan CONTRACT_ADDRESS o CRE_WORKFLOW_OWNER en el .env");
  }

  const forwarderAddress = "0xF8344CFd5c43616a4366C34E3EEE75af79a74482";

  const dBet = await hre.ethers.getContractAt("DBet", contractAddress);

  console.log("Dando permisos al Forwarder de Chainlink CRE...");

  const ownerTx = await dBet.setWorkflowOwner(workflowOwner);
  await ownerTx.wait();

  const tx = await dBet.setKeystoneForwarder(forwarderAddress);
  await tx.wait();

  console.log(
    "¡Permisos concedidos! El sistema ya puede inyectar datos de forma segura.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
