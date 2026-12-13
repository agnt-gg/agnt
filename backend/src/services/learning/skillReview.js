import { skillIdentity, skillMetadata } from '../../utils/skillTrust.js';
import { hash, learningError } from './learningContract.js';

export function acceptedMetadata(skill, version, contentHash, at) {
  const metadata = skillMetadata(skill);
  const summary = version.trace_analysis_summary ? JSON.parse(version.trace_analysis_summary) : {};
  if (summary.lessonEvidence) {
    const links = metadata.lessonLinks || [];
    if (!links.some(link => link.evidenceSet === summary.lessonEvidence.evidenceSet)) {
      metadata.lessonLinks = [...links, summary.lessonEvidence];
    }
  }
  metadata.skillforge = { ...metadata.skillforge, status: 'accepted', currentVersion: version.version,
    acceptance: { userId: skill.user_id, versionId: version.id, contentHash, at } };
  return metadata;
}

async function draft(service, userId, { skillId, versionId }) {
  const skill = await service.get('SELECT * FROM skills WHERE id=? AND user_id=? AND is_builtin=0', [skillId, userId]);
  const version = await service.get("SELECT * FROM skill_versions WHERE id=? AND skill_id=? AND user_id=? AND status='draft'", [versionId, skillId, userId]);
  if (!skill || !version?.instructions?.trim()) throw learningError('draft_unavailable', 409);
  const contentHash = skillIdentity(skill, 'database', version.instructions).content_hash;
  return { skill, version, patch: { skillId, versionId, contentHash,
    previousHash: hash([skill.instructions, skill.metadata]), evidenceHash: hash(version.trace_analysis_summary) } };
}

export async function skillProposal(service, userId, result) {
  const { skill, version, patch } = await draft(service, userId, result);
  return { kind: 'skill_version', capability: 'skill:' + hash([skill.id, patch.contentHash]), patch,
    title: ('Review skill: ' + skill.name).slice(0, 200), targetPath: version.id,
    diffSummary: 'Draft v' + version.version + '. Content checked, effectiveness unproven. Review before accepting: ' + version.instructions.slice(0, 360) };
}

export async function checkDraft(service, userId, spec) {
  const current = await draft(service, userId, spec.patch);
  if (hash(current.patch) !== hash(spec.patch) || spec.capability !== 'skill:' + hash([current.skill.id, current.patch.contentHash])) {
    throw learningError('draft_changed', 409);
  }
  return current;
}

export async function publishSkill(service, userId, proposal) {
  const { skill, version, patch } = await checkDraft(service, userId, proposal);
  const metadata = JSON.stringify(acceptedMetadata(skill, version, patch.contentHash, new Date(service.clock()).toISOString()));
  const previous = await service.all("SELECT id FROM skill_versions WHERE skill_id=? AND user_id=? AND status='active'", [skill.id, userId]);
  await service.run("UPDATE skills SET instructions=?, metadata=?, updated_at=datetime('now') WHERE id=? AND user_id=?",
    [version.instructions, metadata, skill.id, userId]);
  await service.run("UPDATE skill_versions SET status=CASE WHEN id=? THEN 'active' ELSE 'superseded' END WHERE skill_id=? AND user_id=? AND (status='active' OR id=?)",
    [version.id, skill.id, userId, version.id]);
  return { previous, instructions: skill.instructions, metadata: skill.metadata, afterHash: hash([version.instructions, metadata]) };
}

export async function restoreSkill(service, userId, proposal) {
  const { skillId, versionId } = proposal.patch;
  const receipt = proposal.rollback.applyReceipt;
  const skill = await service.get('SELECT instructions, metadata FROM skills WHERE id=? AND user_id=?', [skillId, userId]);
  if (!skill || hash([skill.instructions, skill.metadata]) !== receipt.afterHash) throw learningError('skill_changed', 409);
  const changed = await service.run("UPDATE skill_versions SET status='draft' WHERE id=? AND skill_id=? AND user_id=? AND status='active'", [versionId, skillId, userId]);
  if (changed !== 1) throw learningError('skill_changed', 409);
  for (const { id } of receipt.previous) {
    if (await service.run("UPDATE skill_versions SET status='active' WHERE id=? AND skill_id=? AND user_id=? AND status='superseded'", [id, skillId, userId]) !== 1) {
      throw learningError('skill_changed', 409);
    }
  }
  await service.run("UPDATE skills SET instructions=?, metadata=?, updated_at=datetime('now') WHERE id=? AND user_id=?",
    [receipt.instructions, receipt.metadata, skillId, userId]);
}
