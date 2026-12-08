import { formatBlock } from '../state.mjs';
import { applySectionBudget } from './budget.mjs';
import { assignmentPointers } from './pointers.mjs';
import { ensureRepoPackage } from './repo-package.mjs';
import { resolveContextProviders } from './providers.mjs';

export const ASSEMBLY_ORDER = ['paquete', 'convenciones', 'estado', 'encargo'];

function extractSection(text, name) {
  const re = new RegExp(`## (?:${name})\\n([\\s\\S]*?)(?=\\n## |$)`, 'i');
  const m = re.exec(String(text || ''));
  return m ? m[1].trim() : '';
}

function packageWithoutConventions(text) {
  const structure = extractSection(text, 'Structure|Estructura');
  const verification = extractSection(text, 'Verification|Verificacion');
  const chunks = [];
  if (structure) chunks.push(`## Structure\n${structure}`);
  if (verification) chunks.push(`## Verification\n${verification}`);
  return chunks.join('\n\n').trim();
}

/**
 * Stable order: package → conventions → status → assignment (FR-CX-02).
 */
export function assembleTaskContext(workspace, task, {
  budgetBytes = 48_000,
  providers = [],
  sha,
} = {}) {
  const pkg = ensureRepoPackage(workspace, { sha });
  const conventionsBody = extractSection(pkg.text, 'Conventions|Convenciones') || '(no conventions)';
  const packageBody = packageWithoutConventions(pkg.text) || pkg.text;
  const stateBody = formatBlock(workspace, { excludeId: task?.id });
  const assignmentBody = assignmentPointers(task || {}, workspace);
  const providerBits = resolveContextProviders(providers)
    .map((p) => p.extra(workspace))
    .filter(Boolean)
    .join('\n\n');

  const sections = [
    { id: 'paquete', title: 'Repository package', body: packageBody, priority: 2 },
    { id: 'convenciones', title: 'Conventions', body: conventionsBody, priority: 3 },
    { id: 'estado', title: 'Project status', body: stateBody, priority: 4 },
    { id: 'encargo', title: 'Assignment', body: assignmentBody, priority: 5 },
  ];
  if (providerBits) {
    sections.splice(2, 0, { id: 'grafo', title: 'Additional context', body: providerBits, priority: 1 });
  }
  const budgeted = applySectionBudget(workspace, sections, budgetBytes);
  return {
    sha: pkg.sha,
    packagePath: pkg.path,
    text: budgeted.text,
    bytes: budgeted.bytes,
    fullRef: budgeted.fullRef,
    droppedSections: budgeted.dropped,
    assemblyOrder: ASSEMBLY_ORDER,
  };
}