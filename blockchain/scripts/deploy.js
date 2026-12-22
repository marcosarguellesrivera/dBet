const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

function updateEnvFile(newAddress, envPath, varName) {
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, `${varName}=${newAddress}\n`);
    return;
  }

  let envContent = fs.readFileSync(envPath, "utf8");
  const regex = new RegExp(`^${varName}\\s*=\\s*.*`, "m");

  if (regex.test(envContent)) {
    envContent = envContent.replace(regex, `${varName}=${newAddress}`);
  } else {
    envContent += `\n${varName}=${newAddress}`;
  }

  fs.writeFileSync(envPath, envContent);
  console.log("Enviroment file updated");
}

function updateCreConfigs(newAddress) {
  for (const workflow of ["inject-matches", "resolve-matches"]) {
    for (const target of ["staging", "production"]) {
      const configPath = path.join(
        __dirname,
        `../../chainlink-cre/${workflow}/config.${target}.json`,
      );
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      config.contractAddress = newAddress;
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    }
  }
  console.log("CRE config files updated");
}

async function main() {
  console.log("Deploying contract in Sepolia...");

  const dBet = await hre.ethers.deployContract("DBet");

  await dBet.waitForDeployment();
  const address = await dBet.getAddress();

  console.log("Contract address:", address);
  updateEnvFile(address, path.join(__dirname, "../.env"), "CONTRACT_ADDRESS");
  updateEnvFile(
    address,
    path.join(__dirname, "../../frontend/.env.local"),
    "NEXT_PUBLIC_CONTRACT_ADDRESS",
  );
  updateCreConfigs(address);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
