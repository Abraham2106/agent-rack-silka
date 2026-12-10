import { AgentSession } from 'agent-rack/dist/engine/session.js';

// Rack 0.12.1 keeps the actual process exit code in AgentResult but omits
// it from session status. Surface only the numeric field, not raw results.
// Forwarded whenever the hub reported one, whatever the status: a result
// exists on the completed settle and on the cancelled settle (the child
// exit is the consequence of the cancel), and future adapters may attach
// one to failed settles too. No result / non-integer stays absent.
const getInfo = AgentSession.prototype.getInfo;
AgentSession.prototype.getInfo = function getInfoWithExitCode() {
  const info = getInfo.call(this);
  const exitCode = this.result?.exitCode;
  return Number.isSafeInteger(exitCode)
    ? { ...info, exitCode }
    : info;
};
