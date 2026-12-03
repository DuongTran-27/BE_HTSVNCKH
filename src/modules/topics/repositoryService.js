// Kho đề tài chung (FR08, API_GD2 §9.2): chỉ đề tài CLOSED có kết quả hiện hành đạt.
import { DOWNLOAD_URL_TTL_SECONDS, REPOSITORY_RESULTS } from '@nckh/shared';
import { AppError, notFound } from '../../lib/errors.js';

const inRepo = (result) => ({ status: 'CLOSED', results: { some: { isCurrent: true, result: result ?? { in: REPOSITORY_RESULTS } } } });
const base = (t) => ({ code: t.code, title: t.title, field: t.field ? { name: t.field.name } : null, academicYear: t.round.academicYear, result: t.results[0]?.result ?? null });
const storageDown = () => new AppError(503, 'STORAGE_UNAVAILABLE', 'Kho lưu trữ file đang lỗi, vui lòng thử lại');

export const createRepositoryService = ({ repo, storage, now = () => new Date(), logger }) => ({
  async list(q) {
    const and = [inRepo(q.result)];
    if (q.fieldId) and.push({ fieldId: q.fieldId });
    if (q.academicYear) and.push({ round: { academicYear: q.academicYear } });
    if (q.q) and.push({ id: { in: await repo.searchIds(q.q) } });
    const { total, rows } = await repo.listRepository({ where: { AND: and }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (q.page - 1) * q.pageSize, take: q.pageSize });
    // summaryExcerpt: 300 ký tự đầu (theo code point để không cắt đôi ký tự)
    return { items: rows.map((t) => { const { code, title, field, academicYear, result } = base(t); return { code, title, summaryExcerpt: [...t.summary].slice(0, 300).join(''), field, academicYear, result }; }), page: q.page, pageSize: q.pageSize, total };
  },
  async get(code) {
    const t = await repo.findRepositoryItem({ code, ...inRepo() });
    if (!t) throw notFound();
    const closedAt = t.statusHistory?.[0]?.at ?? t.results[0]?.createdAt ?? null;
    const members = (t.members ?? [])
      .map((m) => ({ fullName: m.user.fullName, role: m.role }))
      .sort((a, b) => (a.role === 'LEADER' ? -1 : b.role === 'LEADER' ? 1 : 0));
    const adv = t.advisings?.[0]?.lecturer;
    const ps = t.processScores?.[0];
    const ca = t.councilAssignments?.[0];
    const docs = t.documents ?? [];
    const key = (d) => `${d.milestoneId ?? ''}|${d.milestoneId ? '' : d.stage}`;
    const maxVer = new Map();
    for (const d of docs) maxVer.set(key(d), Math.max(maxVer.get(key(d)) ?? 0, d.version));
    return {
      topic: {
        ...base(t),
        summary: t.summary,
        objectives: t.objectives,
        keywords: t.keywords ?? [],
        origin: t.origin,
        faculty: t.faculty ? { name: t.faculty.name } : null,
        roundName: t.round?.name ?? null,
        closedAt: closedAt ? closedAt.toISOString() : null,
        members,
        advisor: adv ? { fullName: adv.fullName } : null,
        processScore: ps?.score != null ? ps.score.toFixed(2) : null,
        finalScore: ca?.finalScore != null ? ca.finalScore.toFixed(2) : null,
        documents: docs.map((d) => ({
          id: d.id,
          stage: d.stage,
          kind: d.kind,
          version: d.version,
          fileName: d.fileName,
          sizeBytes: d.sizeBytes,
          externalUrl: d.kind === 'LINK' ? d.externalUrl : null,
          milestoneName: d.milestone?.name ?? null,
          isLatest: d.version === maxVer.get(key(d)),
          uploadedAt: d.uploadedAt.toISOString(),
        })),
      },
    };
  },
  async downloadUrl(user, code, docId, ip) {
    const t = await repo.findRepositoryItem({ code, ...inRepo() });
    if (!t) throw notFound();
    const d = await repo.findRepositoryDocument(docId, t.id);
    if (!d) throw notFound('Không tìm thấy tài liệu');
    if (d.kind !== 'FILE' || !d.publicId) throw new AppError(400, 'VALIDATION_ERROR', 'Tài liệu dạng link, mở trực tiếp đường dẫn');
    const expiresAt = new Date(now().getTime() + DOWNLOAD_URL_TTL_SECONDS * 1000);
    let url;
    try {
      url = await storage.signedDownloadUrl(d.publicId, { expiresAt, attachment: true, fileName: d.fileName });
    } catch (e) {
      logger?.warn({ err: e?.message }, 'Không ký được link tải tài liệu kho');
      throw storageDown();
    }
    await repo.auditNow({ actorId: user.id, action: 'REPOSITORY_DOCUMENT_DOWNLOAD', entityType: 'Document', entityId: d.id, before: null, after: { code, topicId: t.id }, ip });
    return { url, expiresAt: expiresAt.toISOString() };
  },
});
