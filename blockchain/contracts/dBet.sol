// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ConfirmedOwner} from "@chainlink/contracts/src/v0.8/shared/access/ConfirmedOwner.sol";

/// @notice Interface the Chainlink forwarder requires to deliver CRE reports (with ERC165 support).
/// @dev Same as IReceiver in @chainlink/contracts, declared here to avoid pulling in OpenZeppelin.
interface IReceiver {
    function onReport(bytes calldata metadata, bytes calldata report) external;
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

/// @title DBet - Decentralized Sports Betting Platform
/// @notice This contract manages sports bets, match creation and result fetching via Chainlink CRE.
contract DBet is ConfirmedOwner, IReceiver {

    address public keystoneForwarder;

    /// @notice Owner of the CRE workflows allowed to report. The Chainlink forwarder is shared by every
    ///         CRE user, so checking the forwarder alone is not enough: anyone could send reports through it.
    address public workflowOwner;

    /// @notice Actions a CRE report can carry: abi.encode(uint8 action, uint256[] items)
    uint8 public constant ACTION_CREATE = 1;
    uint8 public constant ACTION_SETTLE = 2;

    /// @notice Once true, the forwarder can never be changed again (removes the owner's ability to
    ///         point the contract at an address that could resolve matches arbitrarily).
    bool public forwarderLocked;

    modifier onlyForwarder() {
        require(msg.sender == keystoneForwarder, "Acceso denegado: Solo el Forwarder de CRE");
        _;
    }

    bool private _locked;

    modifier nonReentrant() {
        require(!_locked, "Reentrada no permitida");
        _locked = true;
        _;
        _locked = false;
    }

    modifier validMatch(uint256 _matchId) {
        require(_matchId >= 1 && _matchId <= matchCounter, "Partido inexistente");
        _;
    }

    function setKeystoneForwarder(address _forwarder) external onlyOwner {
        require(!forwarderLocked, "Forwarder bloqueado");
        require(_forwarder != address(0), "Direccion invalida");
        keystoneForwarder = _forwarder;
        emit ForwarderUpdated(_forwarder);
    }

    /// @notice Sets the address that owns the CRE workflows. Reports are rejected until it is set.
    function setWorkflowOwner(address _workflowOwner) external onlyOwner {
        require(!forwarderLocked, "Forwarder bloqueado");
        require(_workflowOwner != address(0), "Direccion invalida");
        workflowOwner = _workflowOwner;
        emit WorkflowOwnerUpdated(_workflowOwner);
    }

    /// @notice Permanently freezes the forwarder and the workflow owner. Call it once the CRE workflow is final.
    function lockForwarder() external onlyOwner {
        require(keystoneForwarder != address(0), "Forwarder sin configurar");
        require(workflowOwner != address(0), "Workflow owner sin configurar");
        forwarderLocked = true;
        emit ForwarderLocked(keystoneForwarder);
    }

    uint256 public constant MINIMUM_BET = 0.01 ether;
    uint256 public constant CLAIM_DEADLINE = 7 days;
    /// @notice If the oracle has not resolved a match this long after kick-off, anyone can cancel it
    ///         so that every bettor can recover their stake.
    uint256 public constant RESOLUTION_TIMEOUT = 3 days;
    uint256 public matchCounter;

    struct MatchData {
        uint256 startTime;
        uint256 endTime;
        uint256 totalClaimed;
        uint32 apiMatchId;
        uint16 teamA;
        uint16 teamB;
        uint16 winningTeam;
        bool isResolved;
        bool betsOpen;
        bool swept;
        mapping(uint256 => uint256) pools;
    }

    struct BetData {
        uint256 amount;
        uint16 selectedTeam;
        bool hasClaimed;
    }

    /// @dev Everything the frontend shows about a match. pools is indexed by outcome (0 is unused).
    struct MatchView {
        uint256 id;
        uint256 startTime;
        uint256 endTime;
        uint256[4] pools;
        uint256 betAmount;
        uint16 teamA;
        uint16 teamB;
        uint16 winningTeam;
        uint16 selectedTeam;
        bool isResolved;
        bool isCancelled;
        bool hasClaimed;
    }

    mapping(uint256 => MatchData) public matches;
    mapping(bytes32 => bool) public matchExists;
    mapping(uint256 => mapping(address => BetData)) public userBets;

    /// @notice True when a match was cancelled (postponed, oracle timeout, or nobody bet on the winner).
    ///         Kept outside MatchData so the public `matches` getter keeps its current shape.
    mapping(uint256 => bool) public cancelled;

    event MatchCreated(uint256 indexed matchId, uint16 teamA, uint16 teamB, uint256 startTime);
    event BetPlaced(uint256 indexed matchId, address indexed user, uint16 team, uint256 amount);
    event MatchResolved(uint256 indexed matchId, uint16 winningTeam);
    event RewardClaimed(uint256 indexed matchId, address indexed user, uint256 rewardAmount);
    event FundsSwept(uint256 indexed matchId, uint256 amount);
    event MatchCancelled(uint256 indexed matchId);
    event BetRefunded(uint256 indexed matchId, address indexed user, uint256 amount);
    event ForwarderUpdated(address indexed forwarder);
    event WorkflowOwnerUpdated(address indexed workflowOwner);
    event ForwarderLocked(address indexed forwarder);

    constructor() ConfirmedOwner(msg.sender) {}

    /// @notice Entry point for CRE: the Chainlink forwarder calls it after verifying the DON signatures
    /// @dev Metadata is packed as workflowId (32) | workflowName (10) | workflowOwner (20) | reportId (2, optional).
    ///      Items that no longer apply are skipped instead of reverting, so one of them cannot block the rest
    ///      and a report delivered twice has no effect.
    function onReport(bytes calldata metadata, bytes calldata report) external override onlyForwarder {
        require(metadata.length >= 62, "Metadatos invalidos");
        require(
            workflowOwner != address(0) && address(bytes20(metadata[42:62])) == workflowOwner,
            "Workflow no autorizado"
        );

        (uint8 action, uint256[] memory items) = abi.decode(report, (uint8, uint256[]));

        if (action == ACTION_CREATE) {
            _createMatches(items);
        } else if (action == ACTION_SETTLE) {
            _settleMatches(items);
        } else {
            revert("Accion desconocida");
        }
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        // 0x01ffc9a7 is the ERC165 interface id
        return interfaceId == IReceiver.onReport.selector || interfaceId == 0x01ffc9a7;
    }

    /// @notice Page of matches with their pools and the bet of a user, for the frontend
    /// @param from First match ID (IDs start at 1)
    /// @param user Bettor to look up, or the zero address
    function getMatches(uint256 from, uint256 count, address user)
        external
        view
        returns (MatchView[] memory page)
    {
        if (from == 0 || from > matchCounter) return page;
        uint256 available = matchCounter - from + 1;
        page = new MatchView[](count < available ? count : available);

        for (uint256 i = 0; i < page.length; i++) {
            uint256 id = from + i;
            MatchData storage current = matches[id];
            BetData storage userBet = userBets[id][user];
            MatchView memory item = page[i];

            item.id = id;
            item.startTime = current.startTime;
            item.endTime = current.endTime;
            for (uint256 outcome = 1; outcome <= 3; outcome++) {
                item.pools[outcome] = current.pools[outcome];
            }
            item.betAmount = userBet.amount;
            item.teamA = current.teamA;
            item.teamB = current.teamB;
            item.winningTeam = current.winningTeam;
            item.selectedTeam = userBet.selectedTeam;
            item.isResolved = current.isResolved;
            item.isCancelled = cancelled[id];
            item.hasClaimed = userBet.hasClaimed;
        }
    }

    /// @notice Matches that have started and still have no result, oldest first
    /// @dev Meant to be called off-chain by the CRE workflow
    function getPendingMatches(uint256 maxResults)
        external
        view
        returns (uint256[] memory ids, uint256[] memory apiMatchIds, uint256[] memory startTimes)
    {
        ids = new uint256[](maxResults);
        apiMatchIds = new uint256[](maxResults);
        startTimes = new uint256[](maxResults);
        uint256 found = 0;

        for (uint256 i = 1; i <= matchCounter && found < maxResults; i++) {
            MatchData storage current = matches[i];
            if (current.isResolved || cancelled[i] || current.startTime > block.timestamp) continue;
            ids[found] = i;
            apiMatchIds[found] = current.apiMatchId;
            startTimes[found] = current.startTime;
            found++;
        }

        assembly {
            mstore(ids, found)
            mstore(apiMatchIds, found)
            mstore(startTimes, found)
        }
    }

    /// @notice Receives the packed matches directly, for the mock oracle script
    function receiveMatches(bytes calldata payload) external onlyForwarder {
        _createMatches(abi.decode(payload, (uint256[])));
    }

    function _createMatches(uint256[] memory packedMatches) internal {
        for(uint i = 0; i < packedMatches.length; i++) {
            uint256 packed = packedMatches[i];

            uint16 teamB = uint16(packed);
            uint16 teamA = uint16(packed >> 16);
            uint32 apiMatchId = uint32(packed >> 32);
            uint256 startTime = uint256(uint64(packed >> 64));

            _createMatchInternal(apiMatchId, teamA, teamB, startTime);
        }
    }

    /// @dev Each item is (matchId << 16) | outcome, where outcome 0 cancels the match
    function _settleMatches(uint256[] memory items) internal {
        for (uint256 i = 0; i < items.length; i++) {
            uint16 outcome = uint16(items[i]);
            uint256 matchId = items[i] >> 16;

            if (matchId == 0 || matchId > matchCounter || outcome > 3) continue;
            if (matches[matchId].isResolved || cancelled[matchId]) continue;

            if (outcome == 0) {
                _cancelMatch(matchId);
            } else {
                _resolveMatch(matchId, outcome);
            }
        }
    }

    /// @notice Receives the result of a match directly, for the mock oracle script
    function resolveMatch(uint256 matchId, uint16 winningTeam) external onlyForwarder {
        _resolveMatch(matchId, winningTeam);
    }

    /// @dev If nobody bet on the winning outcome the match is cancelled and every stake becomes refundable,
    ///      instead of leaving the whole pool to be swept by the owner.
    function _resolveMatch(uint256 matchId, uint16 winningTeam) internal validMatch(matchId) {
        require(!matches[matchId].isResolved, "El partido ya se ha resuelto");
        require(!cancelled[matchId], "El partido esta cancelado");
        require(winningTeam >= 1 && winningTeam <= 3, "El ganador no es valido");

        matches[matchId].isResolved = true;
        matches[matchId].winningTeam = winningTeam;
        matches[matchId].endTime = block.timestamp;

        emit MatchResolved(matchId, winningTeam);

        if (matches[matchId].pools[winningTeam] == 0) {
            cancelled[matchId] = true;
            emit MatchCancelled(matchId);
        }
    }

    /// @notice Cancels a match that has not been resolved (e.g. postponed or suspended). Oracle only.
    function cancelMatch(uint256 matchId) external onlyForwarder {
        _cancelMatch(matchId);
    }

    /// @notice Permissionless cancellation when the oracle never delivered a result.
    function cancelUnresolvedMatch(uint256 matchId) external validMatch(matchId) {
        require(
            block.timestamp > matches[matchId].startTime + RESOLUTION_TIMEOUT,
            "Aun no ha vencido el plazo de resolucion"
        );
        _cancelMatch(matchId);
    }

    function _cancelMatch(uint256 matchId) internal validMatch(matchId) {
        require(!matches[matchId].isResolved, "El partido ya se ha resuelto");
        require(!cancelled[matchId], "El partido ya esta cancelado");

        cancelled[matchId] = true;
        matches[matchId].endTime = block.timestamp;

        emit MatchCancelled(matchId);
    }

    /// @notice Internal logic to create a match and prevent duplicates
    /// @dev Uses keccak256 hash to verify uniqueness based on teams and start time
    function _createMatchInternal(uint32 _apiMatchId, uint16 _teamA, uint16 _teamB, uint256 _startTime) internal {
        // Skipped rather than reverted: one match that has already started must not discard the whole batch
        if (_startTime <= block.timestamp) return;

        bytes32 matchHash = keccak256(abi.encodePacked(_teamA, _teamB, _startTime));

        if (matchExists[matchHash]) {
            return;
        }
        matchExists[matchHash] = true;
        matchCounter++;

        MatchData storage newMatch = matches[matchCounter];
        newMatch.apiMatchId = _apiMatchId;
        newMatch.teamA = _teamA;
        newMatch.teamB = _teamB;
        newMatch.isResolved = false;
        newMatch.winningTeam = 0;
        newMatch.startTime = _startTime;

        emit MatchCreated(matchCounter, _teamA, _teamB, _startTime);
    }

    /// @notice Allows a user to place a bet on a specific team/outcome
    /// @dev Betting again on the same match adds to the stake, but only on the same outcome
    /// @param _matchId The internal ID of the match
    /// @param _team The selected outcome (1: Home, 2: Away, 3: Draw)
    function bet(uint256 _matchId, uint16 _team) external payable {
        require(block.timestamp < matches[_matchId].startTime, "El partido ha comenzado, no se aceptan apuestas");
        require(!cancelled[_matchId], "El partido esta cancelado");
        require(msg.value >= MINIMUM_BET, "Cantidad apostada muy baja");
        require(!matches[_matchId].isResolved, "El partido ya se ha resuelto");
        require(_team >= 1 && _team <= 3, "El ganador no es valido");

        BetData storage userBet = userBets[_matchId][msg.sender];
        require(
            userBet.amount == 0 || userBet.selectedTeam == _team,
            "Solo puedes ampliar la apuesta al mismo resultado"
        );

        matches[_matchId].pools[_team] += msg.value;
        userBet.amount += msg.value;
        userBet.selectedTeam = _team;

        emit BetPlaced(_matchId, msg.sender, _team, msg.value);
    }

    /// @notice Allows a winning user to claim their proportional reward from the pool
    /// @param _matchId The internal ID of the resolved match
    function claimReward(uint256 _matchId) external nonReentrant {
        MatchData storage currentMatch = matches[_matchId];
        BetData storage userBet = userBets[_matchId][msg.sender];

        require(currentMatch.isResolved, "Partido sin resolver");
        require(!cancelled[_matchId], "Partido cancelado: usa refund");
        require(userBet.amount > 0, "No se ha apostado a este partido");
        require(!userBet.hasClaimed, "Recompensa ya reclamada");
        require(userBet.selectedTeam == currentMatch.winningTeam, "No has obtenido ninguna recompensa");
        require(block.timestamp <= currentMatch.endTime + CLAIM_DEADLINE, "Ya no se pueden reclamar las recompensas");

        userBet.hasClaimed = true;

        uint256 reward = _rewardOf(currentMatch, userBet.amount);
        currentMatch.totalClaimed += reward;

        (bool success, ) = payable(msg.sender).call{value: reward}("");
        require(success, "Transfer failed");

        emit RewardClaimed(_matchId, msg.sender, reward);
    }

    /// @notice Returns the full stake of a bet placed on a cancelled match. No deadline applies.
    /// @param _matchId The internal ID of the cancelled match
    function refund(uint256 _matchId) external nonReentrant {
        require(cancelled[_matchId], "El partido no esta cancelado");

        BetData storage userBet = userBets[_matchId][msg.sender];

        require(userBet.amount > 0, "No se ha apostado a este partido");
        require(!userBet.hasClaimed, "Recompensa ya reclamada");

        userBet.hasClaimed = true;
        uint256 amount = userBet.amount;

        (bool success, ) = payable(msg.sender).call{value: amount}("");
        require(success, "Transfer failed");

        emit BetRefunded(_matchId, msg.sender, amount);
    }

    /// @notice Collects every pending reward and refund of the caller in a single transfer
    /// @dev Matches with nothing to collect (lost, already claimed, expired, repeated...) are skipped
    /// @param _matchIds The internal IDs of the matches to collect
    function claimAll(uint256[] calldata _matchIds) external nonReentrant {
        uint256 total = 0;

        for (uint256 i = 0; i < _matchIds.length; i++) {
            uint256 matchId = _matchIds[i];
            MatchData storage currentMatch = matches[matchId];
            BetData storage userBet = userBets[matchId][msg.sender];

            if (userBet.amount == 0 || userBet.hasClaimed) continue;

            if (cancelled[matchId]) {
                userBet.hasClaimed = true;
                total += userBet.amount;
                emit BetRefunded(matchId, msg.sender, userBet.amount);
            } else if (
                currentMatch.isResolved &&
                userBet.selectedTeam == currentMatch.winningTeam &&
                block.timestamp <= currentMatch.endTime + CLAIM_DEADLINE
            ) {
                userBet.hasClaimed = true;
                uint256 reward = _rewardOf(currentMatch, userBet.amount);
                currentMatch.totalClaimed += reward;
                total += reward;
                emit RewardClaimed(matchId, msg.sender, reward);
            }
        }

        require(total > 0, "No tienes nada que cobrar");

        (bool success, ) = payable(msg.sender).call{value: total}("");
        require(success, "Transfer failed");
    }

    /// @dev Share of the whole pool for a winning stake
    function _rewardOf(MatchData storage currentMatch, uint256 stake) private view returns (uint256) {
        uint256 totalMatchPool = currentMatch.pools[1] + currentMatch.pools[2] + currentMatch.pools[3];
        return (stake * totalMatchPool) / currentMatch.pools[currentMatch.winningTeam];
    }

    /// @notice Allows the owner to sweep any funds left unclaimed after the deadline
    /// @param _matchId The internal ID of the resolved match
    function sweepUnclaimedFunds(uint256 _matchId) external onlyOwner nonReentrant {
        MatchData storage currentMatch = matches[_matchId];

        require(currentMatch.isResolved, "El partido no se ha resuelto");
        require(!cancelled[_matchId], "Partido cancelado");
        require(!currentMatch.swept, "Fondos ya barridos");
        require(block.timestamp > currentMatch.endTime + CLAIM_DEADLINE, "El periodo de barrido no ha comenzado");

        uint256 totalMatchPool = currentMatch.pools[1] + currentMatch.pools[2] + currentMatch.pools[3];
        uint256 amount = totalMatchPool - currentMatch.totalClaimed;

        require(amount > 0, "No hay fondos que barrer");

        currentMatch.swept = true;

        (bool success, ) = payable(owner()).call{value: amount}("");
        require(success, "Fallo en el barrido de fondos");

        emit FundsSwept(_matchId, amount);
    }
}
