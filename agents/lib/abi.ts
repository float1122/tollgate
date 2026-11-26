// Minimal ABIs used by the agents (kept in sync with contracts/).
export const ESCROW_ABI = [
  "function openJob((bytes32 jobId,address principal,address agent,address payee,address token,uint256 amount,bytes32 requestHash,uint64 deadline,uint64 validUntil) m, bytes agentSig)",
  "function settle(bytes32 jobId, bytes32 responseHash, bytes acceptanceSig)",
  "function refund(bytes32 jobId)",
  "function reject(bytes32 jobId)",
  "function jobs(bytes32) view returns (address principal,address agent,address payee,address token,uint256 amount,bytes32 requestHash,bytes32 responseHash,uint64 deadline,uint64 day,uint8 status)",
  "function policies(address,address,address) view returns (uint128 maxPerCall,uint128 dailyLimit)",
  "function spentToday(address principal,address agent,address token) view returns (uint256)",
  "event JobOpened(bytes32 indexed jobId,address indexed principal,address agent,address indexed payee,address token,uint256 amount,bytes32 requestHash,uint64 deadline)",
  "event JobSettled(bytes32 indexed jobId,address indexed payee,address token,uint256 amount,bytes32 responseHash)",
  "event JobRefunded(bytes32 indexed jobId,address indexed principal,address token,uint256 amount,uint8 reason)",
  "error NoPolicy()",
  "error PerCallLimitExceeded()",
  "error DailyLimitExceeded()",
  "error BadSignature()",
  "error MandateExpired()",
  "error BadDeadline()",
  "error ZeroAmount()",
  "error JobExists()",
  "error JobNotOpen()",
  "error DeadlinePassed()",
  "error DeadlineNotReached()",
  "error NotPayee()",
];

export const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

export enum JobStatus {
  None = 0,
  Open = 1,
  Settled = 2,
  Refunded = 3,
}
