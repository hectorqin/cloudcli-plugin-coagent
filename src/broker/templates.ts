import fs from 'node:fs';
import path from 'node:path';
import type { MergeStrategyName, Provider, TemplateDTO, TemplateStepDTO } from '../shared/protocol.js';
import { DATA_DIR } from './paths.js';
import standardPipeline from '../../templates/standard-pipeline.md?raw';
import featurePair from '../../templates/feature-pair.md?raw';
import bugfix from '../../templates/bugfix.md?raw';
import { isProvider, providerList } from '../shared/providers.js';

export interface PlanTemplate extends TemplateDTO {
  body: string;
  autoReview: boolean;
  maxRounds: number;
  mergeStrategy: MergeStrategyName;
  budget?: number;
  autoHandoffAfterMinutes?: number;
}

const BUILT_INS: Readonly<Record<string, string>> = {
  'standard-pipeline.md': standardPipeline,
  'feature-pair.md': featurePair,
  'bugfix.md': bugfix,
};
const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const ROLE = /^[a-z0-9][a-z0-9_-]*$/;

const error = (origin: string, message: string): never => { throw new Error(`Invalid plan template ${origin}: ${message}`); };

function stringValue(raw: string, origin: string, field: string): string {
  const value = raw.trim();
  if (!value) return error(origin, `${field} must be a non-empty string`);
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed !== 'string' || !parsed.trim()) return error(origin, `${field} must be a non-empty string`);
      return parsed;
    } catch { return error(origin, `${field} has invalid double-quoted syntax`); }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) return error(origin, `${field} has invalid single-quoted syntax`);
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.includes('#')) return error(origin, `${field} contains an unquoted #; inline YAML comments are not supported (quote the value)`);
  if (/^[\[{]/.test(value) || /[\]}]$/.test(value)) return error(origin, `${field} must be a scalar string`);
  return value;
}

function positiveNumber(raw: string, origin: string, field: string, integer: boolean): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    return error(origin, `${field} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  return value;
}

/** Parse the deliberately small, documented YAML subset used by plan templates. */
export function parseTemplate(markdown: string, origin = '<template>'): PlanTemplate {
  const normalized = markdown.replaceAll('\r\n', '\n');
  if (!normalized.startsWith('---\n')) return error(origin, 'must start with YAML frontmatter delimited by ---');
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) return error(origin, 'frontmatter is missing its closing ---');
  const frontmatter = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  if (!body) return error(origin, 'plan body must not be empty');

  const scalars = new Map<string, string>();
  const steps: TemplateStepDTO[] = [];
  let current: Record<string, string> | null = null;
  let inSteps = false;
  let sawSteps = false;
  const finishStep = () => {
    if (!current) return;
    const unknown = Object.keys(current).filter((key) => !['role', 'provider', 'note'].includes(key));
    if (unknown.length) error(origin, `unknown steps field ${unknown[0]}`);
    const role = current.role && stringValue(current.role, origin, 'steps.role');
    if (!role || !ROLE.test(role)) error(origin, 'each step role must use lowercase letters, digits, _ or -');
    const provider = current.provider === undefined ? undefined : stringValue(current.provider, origin, 'steps.provider') as Provider;
    if (provider !== undefined && !isProvider(provider)) error(origin, `steps.provider must be ${providerList()}`);
    const note = current.note === undefined ? undefined : stringValue(current.note, origin, 'steps.note');
    steps.push({ role, ...(provider ? { provider } : {}), ...(note ? { note } : {}) });
    current = null;
  };

  for (const [index, line] of frontmatter.split('\n').entries()) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (/^steps:\s*$/.test(line)) {
      if (sawSteps) error(origin, 'duplicate field steps');
      finishStep(); inSteps = true; sawSteps = true; continue;
    }
    if (inSteps && /^\s+-\s+/.test(line)) {
      finishStep(); current = {};
      const match = /^\s+-\s+([a-z_]+):\s*(.*)$/.exec(line)
        ?? error(origin, `line ${index + 2}: step entries must be "- field: value"`);
      current[match[1]] = match[2];
      continue;
    }
    if (inSteps && /^\s+/.test(line)) {
      const step = current ?? error(origin, `line ${index + 2}: step field appears before a list item`);
      const match = /^\s+([a-z_]+):\s*(.*)$/.exec(line) ?? error(origin, `line ${index + 2}: invalid step field`);
      if (Object.hasOwn(step, match[1])) error(origin, `duplicate steps field ${match[1]}`);
      step[match[1]] = match[2];
      continue;
    }
    finishStep();
    inSteps = false;
    const match = /^([a-z_]+):\s*(.*)$/.exec(line) ?? error(origin, `line ${index + 2}: expected "field: value"`);
    if (scalars.has(match[1])) error(origin, `duplicate field ${match[1]}`);
    scalars.set(match[1], match[2]);
  }
  finishStep();

  const allowed = new Set(['name', 'description', 'auto_review', 'max_rounds', 'merge_strategy', 'budget', 'auto_handoff_after_minutes']);
  for (const key of scalars.keys()) if (!allowed.has(key)) error(origin, `unknown frontmatter field ${key}`);
  for (const key of ['name', 'description', 'auto_review', 'max_rounds', 'merge_strategy']) {
    if (!scalars.has(key)) error(origin, `missing required field ${key}`);
  }
  if (!steps.length) error(origin, 'steps must contain at least one item');
  const name = stringValue(scalars.get('name')!, origin, 'name');
  if (!NAME.test(name)) error(origin, 'name must use lowercase letters, digits, _ or - and cannot contain path separators');
  const description = stringValue(scalars.get('description')!, origin, 'description');
  const bool = scalars.get('auto_review')!.trim();
  if (bool !== 'true' && bool !== 'false') error(origin, 'auto_review must be true or false');
  const maxRounds = positiveNumber(scalars.get('max_rounds')!, origin, 'max_rounds', true);
  const mergeStrategy = stringValue(scalars.get('merge_strategy')!, origin, 'merge_strategy') as MergeStrategyName;
  if (mergeStrategy !== 'local' && mergeStrategy !== 'pull_request') error(origin, 'merge_strategy must be local or pull_request');
  const budget = scalars.has('budget') ? positiveNumber(scalars.get('budget')!, origin, 'budget', true) : undefined;
  const autoHandoffAfterMinutes = scalars.has('auto_handoff_after_minutes')
    ? positiveNumber(scalars.get('auto_handoff_after_minutes')!, origin, 'auto_handoff_after_minutes', false) : undefined;
  return {
    name, description, source: 'built-in', steps, body, autoReview: bool === 'true', maxRounds, mergeStrategy,
    ...(budget !== undefined ? { budget } : {}),
    ...(autoHandoffAfterMinutes !== undefined ? { autoHandoffAfterMinutes } : {}),
  };
}

function readDirectory(dir: string, source: TemplateDTO['source']): PlanTemplate[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Cannot read ${source} plan templates: ${(e as Error).message}`);
  }
  const root = fs.realpathSync(dir);
  const templates: PlanTemplate[] = [];
  for (const entry of entries.filter((item) => item.name.endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.includes('/') || entry.name.includes('\\') || entry.name === '..') error(`${source}/${entry.name}`, 'path traversal is not allowed');
    const filename = path.join(dir, entry.name);
    const target = fs.realpathSync(filename);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) error(`${source}/${entry.name}`, 'symlink points outside the templates directory');
    const stat = fs.statSync(target);
    if (!stat.isFile()) error(`${source}/${entry.name}`, 'template must be a regular file');
    const template = parseTemplate(fs.readFileSync(target, 'utf8'), `${source}/${entry.name}`);
    if (`${template.name}.md` !== entry.name) error(`${source}/${entry.name}`, `name must match filename (${entry.name.slice(0, -3)})`);
    template.source = source;
    templates.push(template);
  }
  return templates;
}

/** Load templates in override order: repository, user data directory, then plugin built-ins. */
export function loadTemplates(leadRepo: string | null, dataDir = DATA_DIR): PlanTemplate[] {
  const sources: PlanTemplate[][] = [
    leadRepo ? readDirectory(path.join(leadRepo, '.coagent', 'templates'), 'repo') : [],
    readDirectory(path.join(dataDir, 'templates'), 'user'),
    Object.entries(BUILT_INS).map(([filename, markdown]) => {
      const template = parseTemplate(markdown, `built-in/${filename}`);
      if (`${template.name}.md` !== filename) error(`built-in/${filename}`, 'name must match filename');
      return template;
    }),
  ];
  const found = new Map<string, PlanTemplate>();
  for (const templates of sources) for (const template of templates) {
    if (found.has(template.name)) continue;
    found.set(template.name, template);
  }
  return [...found.values()];
}
