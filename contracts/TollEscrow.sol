// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title TollEscrow
/// @notice Pay-per-call escrow for agent-to-agent API payments.
///         A principal (human or treasury) sets a spending policy for its agent key.
///         The agent signs an EIP-712 Payment Mandate for one call; anyone (a gateway/relayer)
///         submits it, which locks the stablecoin from the principal. When the agent has seen the
///         service response it signs an Acceptance over the response hash, and anyone can settle
///         to the payee. If nobody settles before the deadline, anyone can refund the principal.
contract TollEscrow is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open,
        Settled,
        Refunded
    }

    enum RefundReason {
        Timeout,
        Rejected
    }

    struct Mandate {
        bytes32 jobId;
        address principal;
        address agent;
        address payee;
        address token;
        uint256 amount;
        bytes32 requestHash;
        uint64 deadline; // settle before, refund after
        uint64 validUntil; // mandate must be submitted before this
    }

    struct Job {
        address principal;
        address agent;
        address payee;
        address token;
        uint256 amount;
        bytes32 requestHash;
        bytes32 responseHash;
        uint64 deadline;
        uint64 day; // spending window the amount was counted in
        Status status;
    }

    struct Policy {
        uint128 maxPerCall;
        uint128 dailyLimit;
    }

    bytes32 public constant MANDATE_TYPEHASH = keccak256(
        "Mandate(bytes32 jobId,address principal,address agent,address payee,address token,uint256 amount,bytes32 requestHash,uint64 deadline,uint64 validUntil)"
    );
    bytes32 public constant ACCEPTANCE_TYPEHASH = keccak256("Acceptance(bytes32 jobId,bytes32 responseHash)");
    uint64 public constant MAX_JOB_DURATION = 7 days;

    mapping(bytes32 => Job) public jobs;
    /// principal => agent => token => policy
    mapping(address => mapping(address => mapping(address => Policy))) public policies;
    /// principal => agent => token => day => spent
    mapping(address => mapping(address => mapping(address => mapping(uint64 => uint256)))) public spent;

    event PolicySet(
        address indexed principal, address indexed agent, address indexed token, uint128 maxPerCall, uint128 dailyLimit
    );
    event JobOpened(
        bytes32 indexed jobId,
        address indexed principal,
        address agent,
        address indexed payee,
        address token,
        uint256 amount,
        bytes32 requestHash,
        uint64 deadline
    );
    event JobSettled(bytes32 indexed jobId, address indexed payee, address token, uint256 amount, bytes32 responseHash);
    event JobRefunded(
        bytes32 indexed jobId, address indexed principal, address token, uint256 amount, RefundReason reason
    );

    error NoPolicy();
    error PerCallLimitExceeded();
    error DailyLimitExceeded();
    error BadSignature();
    error MandateExpired();
    error BadDeadline();
    error ZeroAmount();
    error JobExists();
    error JobNotOpen();
    error DeadlinePassed();
    error DeadlineNotReached();
    error NotPayee();

    constructor() EIP712("Tollgate", "1") {}

    /// @notice Set or revoke (both limits zero) the spending policy of `agent` for `token`.
    function setPolicy(address agent, address token, uint128 maxPerCall, uint128 dailyLimit) external {
        policies[msg.sender][agent][token] = Policy(maxPerCall, dailyLimit);
        emit PolicySet(msg.sender, agent, token, maxPerCall, dailyLimit);
    }

    /// @notice Lock funds for one call. Callable by anyone holding a valid agent-signed mandate.
    function openJob(Mandate calldata m, bytes calldata agentSig) external nonReentrant {
        if (m.amount == 0) revert ZeroAmount();
        if (block.timestamp > m.validUntil) revert MandateExpired();
        if (m.deadline <= block.timestamp || m.deadline > block.timestamp + MAX_JOB_DURATION) revert BadDeadline();
        if (jobs[m.jobId].status != Status.None) revert JobExists();
        if (ECDSA.recover(_hashTypedDataV4(_mandateStructHash(m)), agentSig) != m.agent) revert BadSignature();

        uint64 day = _today();
        _spend(m.principal, m.agent, m.token, m.amount, day);

        jobs[m.jobId] = Job({
            principal: m.principal,
            agent: m.agent,
            payee: m.payee,
            token: m.token,
            amount: m.amount,
            requestHash: m.requestHash,
            responseHash: bytes32(0),
            deadline: m.deadline,
            day: day,
            status: Status.Open
        });

        IERC20(m.token).safeTransferFrom(m.principal, address(this), m.amount);
        emit JobOpened(m.jobId, m.principal, m.agent, m.payee, m.token, m.amount, m.requestHash, m.deadline);
    }

    /// @notice Pay the payee once the agent (or principal) accepted the response with this hash.
    function settle(bytes32 jobId, bytes32 responseHash, bytes calldata acceptanceSig) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status != Status.Open) revert JobNotOpen();
        if (block.timestamp > job.deadline) revert DeadlinePassed();
        address signer = ECDSA.recover(
            _hashTypedDataV4(keccak256(abi.encode(ACCEPTANCE_TYPEHASH, jobId, responseHash))), acceptanceSig
        );
        if (signer != job.agent && signer != job.principal) revert BadSignature();

        job.status = Status.Settled;
        job.responseHash = responseHash;
        IERC20(job.token).safeTransfer(job.payee, job.amount);
        emit JobSettled(jobId, job.payee, job.token, job.amount, responseHash);
    }

    /// @notice The payee declines the job; funds return to the principal right away.
    function reject(bytes32 jobId) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status != Status.Open) revert JobNotOpen();
        if (msg.sender != job.payee) revert NotPayee();
        _refund(jobId, job, RefundReason.Rejected);
    }

    /// @notice After the deadline anyone can return unsettled funds to the principal.
    function refund(bytes32 jobId) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status != Status.Open) revert JobNotOpen();
        if (block.timestamp <= job.deadline) revert DeadlineNotReached();
        _refund(jobId, job, RefundReason.Timeout);
    }

    function spentToday(address principal, address agent, address token) external view returns (uint256) {
        return spent[principal][agent][token][_today()];
    }

    function hashMandate(Mandate calldata m) external view returns (bytes32) {
        return _hashTypedDataV4(_mandateStructHash(m));
    }

    function _spend(address principal, address agent, address token, uint256 amount, uint64 day) private {
        Policy memory p = policies[principal][agent][token];
        if (p.maxPerCall == 0 || p.dailyLimit == 0) revert NoPolicy();
        if (amount > p.maxPerCall) revert PerCallLimitExceeded();
        uint256 newSpent = spent[principal][agent][token][day] + amount;
        if (newSpent > p.dailyLimit) revert DailyLimitExceeded();
        spent[principal][agent][token][day] = newSpent;
    }

    function _refund(bytes32 jobId, Job storage job, RefundReason reason) private {
        job.status = Status.Refunded;
        // Give the allowance back if the refund lands in the same spending window.
        if (job.day == _today()) {
            spent[job.principal][job.agent][job.token][job.day] -= job.amount;
        }
        IERC20(job.token).safeTransfer(job.principal, job.amount);
        emit JobRefunded(jobId, job.principal, job.token, job.amount, reason);
    }

    function _mandateStructHash(Mandate calldata m) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                MANDATE_TYPEHASH,
                m.jobId,
                m.principal,
                m.agent,
                m.payee,
                m.token,
                m.amount,
                m.requestHash,
                m.deadline,
                m.validUntil
            )
        );
    }

    function _today() private view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }
}
