import { AgentSession } from 'agent-rack/dist/engine/session.js';
import './rack-conversations.mjs';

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

// Rack keeps the result of the previous turn until the next one succeeds. While
// that turn ran, or when it failed, its status showed the old answer as if it were new.
const { reopenForNextTurn } = AgentSession.prototype;
AgentSession.prototype.reopenForNextTurn = function reopenWithoutOldResult() {
  reopenForNextTurn.call(this);
  this.result = undefined;
  this.reviewResult = undefined;
};
