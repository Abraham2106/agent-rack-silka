import { AgentSession } from 'agent-rack/dist/engine/session.js';

// Rack 0.12.1 keeps the actual process exit code in AgentResult but omits
// it from session status. Surface only the numeric field, not raw results.
const getInfo = AgentSession.prototype.getInfo;
AgentSession.prototype.getInfo = function getInfoWithExitCode() {
  const info = getInfo.call(this);
  const exitCode = this.result?.exitCode;
  return info.status === 'completed' && Number.isSafeInteger(exitCode)
    ? { ...info, exitCode }
    : info;
};
