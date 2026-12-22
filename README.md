# dBet 🎲⛓️

> Un protocolo de apuestas deportivas totalmente descentralizado, automatizado y "trustless" (sin necesidad de confianza), construido sobre Ethereum y Chainlink.

## Sobre el Proyecto

**dBet** es una Aplicación Descentralizada (DApp) Web3 que redefine la experiencia de las apuestas deportivas eliminando el riesgo de contraparte y los puntos centrales de fallo. Las plataformas de apuestas tradicionales dependen de una autoridad central para custodiar los fondos y determinar el resultado de los partidos. Este protocolo sustituye ese modelo de confianza por código inmutable y verdad criptográfica.

A través de **Smart Contracts en Ethereum**, todas las apuestas y los fondos (prize pools) se gestionan completamente *on-chain* mediante un sistema Pari-Mutuel transparente. Los usuarios mantienen la autocustodia de su dinero en todo momento, y los pagos están garantizados por las matemáticas, no por una empresa corporativa.

La innovación central de este protocolo reside en su arquitectura autónoma:
* **Ciclo de vida de partidos automatizado:** dos workflows de **Chainlink CRE** (Runtime Environment) crean los partidos próximos y, cuando terminan, publican el resultado sin intervención humana.
* **Verdad Descentralizada:** los nodos de la red consultan football-data.org, se ponen de acuerdo en la respuesta y la entregan firmada al contrato a través del forwarder de Chainlink. El contrato solo acepta informes de los workflows del dueño configurado.
* **Partidos cancelados:** si un partido se aplaza, se queda 3 días sin resultado o nadie acierta, cada usuario recupera su apuesta íntegra.

## Características Principales

* 🚫 **Trustless y Sin Custodia:** Los contratos inteligentes gestionan todos los fondos. Ninguna entidad central puede congelar tu cuenta o bloquear tus retiradas.
* 🤖 **Totalmente Autónomo:** La creación de partidos y la resolución de resultados están completamente automatizadas con workflows de Chainlink CRE.
* 🔒 **Datos a prueba de manipulaciones:** Los datos deportivos externos se verifican y entregan de forma segura, haciendo que el proceso de resolución sea resistente a cualquier manipulación.
* ⚡ **Optimización de Gas:** El uso de técnicas avanzadas en Solidity, incluyendo operaciones a nivel de bits (bitwise) para desempaquetar datos y delegar la lógica condicional *off-chain*, garantiza un consumo mínimo de gas.
* 🌐 **Full-Stack Web3:** Construido con un backend robusto en Solidity (entorno Hardhat) y un frontend moderno en React/Next.js integrado con Ethers.js.

## Stack Tecnológico

* **Frontend:** Next.js 14+ (App Router), Ethers.js.
* **Smart Contracts:** Solidity 0.8.20+, Hardhat.
* **Oráculos y Automatización:** Chainlink CRE (TypeScript) y la API de football-data.org.
* **Arquitectura:** Modelo híbrido Web3 con optimización de datos *off-chain* mediante Bit-Packing.

## Puesta en Marcha

| Carpeta | Contenido |
| --- | --- |
| `blockchain/` | Contrato, tests y scripts de despliegue (Hardhat) |
| `chainlink-cre/` | `inject-matches` crea partidos cada 12 horas; `resolve-matches` los resuelve o cancela cada hora |
| `frontend/` | Aplicación web (Next.js) |

### Contrato

```bash
cd blockchain
npm install
npx hardhat test
npx hardhat run scripts/deploy.js --network sepolia
npx hardhat run scripts/set-forwarder.js --network sepolia
```

Variables de `blockchain/.env`:

* `SEPOLIA_RPC_URL` y `PRIVATE_KEY`: nodo y cuenta con la que se despliega.
* `CRE_WORKFLOW_OWNER`: dirección con la que se despliegan los workflows. La usa `set-forwarder.js`.
* `CONTRACT_ADDRESS`: la escribe `deploy.js`, que también actualiza `frontend/.env.local` y los `config.*.json` de los workflows.

### Workflows de CRE

Hace falta la CLI de CRE con la sesión iniciada (`cre login`) y bun 1.3: con bun 1.5 el SDK 1.25 no compila. La clave de football-data.org va en `chainlink-cre/.env` como `API_KEY`.

```bash
cd chainlink-cre/resolve-matches && bun install && bun test
cd .. && cre workflow simulate ./resolve-matches --target staging-settings
```

Para probar sin CRE, `set-mock-forwarder.js` da el permiso a tu cuenta y `mock-oracle.js` hace el papel del oráculo.

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Variables de `frontend/.env.local`:

* `NEXT_PUBLIC_CONTRACT_ADDRESS`: dirección del contrato.
* `FOOTBALL_DATA_API_KEY`: para los equipos que no están en `teams.json`.
* `NEXT_PUBLIC_RPC_URL` (opcional): nodo para ver los partidos sin MetaMask. Por defecto, uno público de Sepolia.
