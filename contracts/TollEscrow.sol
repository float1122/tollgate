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
///
///         Delivery proof: before revealing a result the payee commits its hash with `deliver`.
///         A delivered job cannot be refunded by timeout; it pays the payee by default after the
///         dispute window, unless the agent/principal disputes (gasless signature) inside the window,
///         in which case the arbiter decides.
contract TollEscrow is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open,
        Settled,
        Refunded,
        Delivered,
        Disputed
    }

    enum RefundReason {
        Timeout,
        Rejected,
        Arbitrated,
        Cancelled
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
        uint64 deliveredAt;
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
    bytes32 public constant DISPUTE_TYPEHASH = keccak256("Dispute(bytes32 jobId)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Cancel(bytes32 jobId)");
    uint64 public constant MAX_JOB_DURATION = 7 days;
    /// @dev Bounds the dispute window so `deliveredAt + disputeWindow` cannot overflow (which would lock
    ///      every delivered job) and a zero window cannot silently disable disputes.
    uint64 public constant MAX_DISPUTE_WINDOW = 30 days;

    address public immutable arbiter;
    uint64 public immutable disputeWindow;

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
    event JobDelivered(bytes32 indexed jobId, bytes32 responseHash);
    event JobDisputed(bytes32 indexed jobId);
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
    error DepositAmountMismatch();
    error JobExists();
    error JobNotOpen();
    error DeadlinePassed();
    error DeadlineNotReached();
    error NotPayee();
    error NotArbiter();
    error NotDelivered();
    error AlreadyDelivered();
    error ResponseMismatch();
    error DisputeWindowOpen();
    error DisputeWindowClosed();
    error ZeroArbiter();
    error BadDisputeWindow();

    constructor(address arbiter_, uint64 disputeWindow_) EIP712("Tollgate", "1") {
        // Disputed jobs can only be released by the arbiter: a zero arbiter would lock their funds forever.
        if (arbiter_ == address(0)) revert ZeroArbiter();
        if (disputeWindow_ == 0 || disputeWindow_ > MAX_DISPUTE_WINDOW) revert BadDisputeWindow();
        arbiter = arbiter_;
        disputeWindow = disputeWindow_;
    }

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

        IERC20 token = IERC20(m.token);
        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(m.principal, address(this), m.amount);
        uint256 balanceAfter = token.balanceOf(address(this));
        if (balanceAfter < balanceBefore) revert DepositAmountMismatch();
        uint256 received = balanceAfter - balanceBefore;
        if (received != m.amount) revert DepositAmountMismatch();

        jobs[m.jobId] = Job({
            principal: m.principal,
            agent: m.agent,
            payee: m.payee,
            token: m.token,
            amount: received,
            requestHash: m.requestHash,
            responseHash: bytes32(0),
            deadline: m.deadline,
            day: day,
            deliveredAt: 0,
            status: Status.Open
        });

        emit JobOpened(m.jobId, m.principal, m.agent, m.payee, m.token, received, m.requestHash, m.deadline);
    }

    /// @notice Payee commits the hash of its response on-chain before revealing the response.
    function deliver(bytes32 jobId, bytes32 responseHash) external {
        Job storage job = jobs[jobId];
        if (job.status != Status.Open) revert JobNotOpen();
        if (msg.sender != job.payee) revert NotPayee();
        if (block.timestamp > job.deadline) revert DeadlinePassed();
        job.status = Status.Delivered;
        job.responseHash = responseHash;
        job.deliveredAt = uint64(block.timestamp);
        emit JobDelivered(jobId, responseHash);
    }

    /// @notice Pay the payee once the agent (or principal) accepted the response with this hash.
    ///         Works on an open job (before the deadline) or a delivered/disputed one (hash must match).
    function settle(bytes32 jobId, bytes32 responseHash, bytes calldata acceptanceSig) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status == Status.Open) {
            if (block.timestamp > job.deadline) revert DeadlinePassed();
        } else if (job.status == Status.Delivered || job.status == Status.Disputed) {
            if (responseHash != job.responseHash) revert ResponseMismatch();
        } else {
            revert JobNotOpen();
        }
        address signer = ECDSA.recover(
            _hashTypedDataV4(keccak256(abi.encode(ACCEPTANCE_TYPEHASH, jobId, responseHash))), acceptanceSig
        );
        if (signer != job.agent && signer != job.principal) revert BadSignature();
        job.responseHash = responseHash;
        _pay(jobId, job);
    }

    /// @notice After the dispute window, a delivered job pays the payee. Callable by anyone.
    function claim(bytes32 jobId) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status != Status.Delivered) revert NotDelivered();
        if (block.timestamp <= job.deliveredAt + disputeWindow) revert DisputeWindowOpen();
        _pay(jobId, job);
    }

    /// @notice Agent or principal contests a delivery (signed, so a relayer can submit it gaslessly).
    function dispute(bytes32 jobId, bytes calldata disputeSig) external {
        Job storage job = jobs[jobId];
        if (job.status != Status.Delivered) revert NotDelivered();
        if (block.timestamp > job.deliveredAt + disputeWindow) revert DisputeWindowClosed();
        address signer = ECDSA.recover(_hashTypedDataV4(keccak256(abi.encode(DISPUTE_TYPEHASH, jobId))), disputeSig);
        if (signer != job.agent && signer != job.principal) revert BadSignature();
        job.status = Status.Disputed;
        emit JobDisputed(jobId);
    }

    /// @notice Arbiter settles a disputed job either way.
    function resolve(bytes32 jobId, bool payPayee) external nonReentrant {
        Job storage job = jobs[jobId];
        if (msg.sender != arbiter) revert NotArbiter();
        if (job.status != Status.Disputed) revert JobNotOpen();
        if (payPayee) _pay(jobId, job);
        else _refund(jobId, job, RefundReason.Arbitrated);
    }

    /// @notice Agent or principal cancels an undelivered job (e.g. the seller errored): immediate refund,
    ///         and the payee can no longer deliver. Safe for the payee: it only reveals after `deliver`.
    function cancel(bytes32 jobId, bytes calldata cancelSig) external nonReentrant {
        Job storage job = jobs[jobId];
        if (job.status == Status.Delivered || job.status == Status.Disputed) revert AlreadyDelivered();
        if (job.status != Status.Open) revert JobNotOpen();
        address signer = ECDSA.recover(_hashTypedDataV4(keccak256(abi.encode(CANCEL_TYPEHASH, jobId))), cancelSig);
        if (signer != job.agent && signer != job.principal) revert BadSignature();
        _refund(jobId, job, RefundReason.Cancelled);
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
        if (job.status == Status.Delivered || job.status == Status.Disputed) revert AlreadyDelivered();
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

    function _pay(bytes32 jobId, Job storage job) private {
        job.status = Status.Settled;
        IERC20(job.token).safeTransfer(job.payee, job.amount);
        emit JobSettled(jobId, job.payee, job.token, job.amount, job.responseHash);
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
