// Tài liệu FR11/FR24 (API_GD45 §5). Không gọi kho file bên trong transaction có khóa (§1.3).
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { effectiveRoundConfig, DOCUMENT_DRAFT_MAX_PER_TOPIC, DOCUMENT_FILE_TYPES, DOCUMENT_MAX_VERSIONS, DOWNLOAD_URL_TTL_SECONDS } from '@nckh/shared';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { extOf, headMatches, sanitizeFileName, unsupported } from '../../lib/upload.js';
import { relations, canReadExecution, versionReader } from '../topics/service.js';
import { topicName } from '../notifications/notify.js';

const iso = (d) => d.toISOString();
const PROPOSAL_STATES = ['DRAFT', 'NEEDS_REVISION'];
const TERMINAL_STATES = ['CLOSED', 'CANCELLED', 'REJECTED'];
const storageDown = () => new AppError(503, 'STORAGE_UNAVAILABLE', 'Kho lưu trữ file đang lỗi, vui lòng thử lại');

export const presentDocument = (d, isLatest) => ({
  id: d.id, topicId: d.topicId, milestoneId: d.milestoneId, stage: d.stage, kind: d.kind, version: d.version,
  fileName: d.fileName, mimeType: d.mimeType, sizeBytes: d.sizeBytes, externalUrl: d.kind === 'LINK' ? d.externalUrl : null,
  isLate: d.isLate, isLatest, uploadedBy: { id: d.uploadedBy.id, fullName: d.uploadedBy.fullName }, uploadedAt: iso(d.uploadedAt),
  feedbackCount: d._count?.feedbacks ?? 0,
});

export const presentDocumentDraft = (d) => ({
  id: d.id, topicId: d.topicId, milestoneId: d.milestoneId, stage: d.stage, kind: d.kind,
  fileName: d.fileName, mimeType: d.mimeType, sizeBytes: d.sizeBytes, externalUrl: d.kind === 'LINK' ? d.externalUrl : null,
  createdBy: { id: d.createdBy.id, fullName: d.createdBy.fullName }, createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
});

export const createDocumentService = ({ repo, storage, folder, uploadSecret, now = () => new Date(), logger }) => {
  const loadTopic = async (topicId) => {
    const t = await repo.findExecTopic(topicId);
    if (!t) throw notFound();
    return t;
  };
  // canReadExecution (gồm GV cũ được cấp quyền đọc); GV được đề nghị chỉ xem đề cương (G23)
  // Trả hàm uploadedAt → được đọc, hoặc null. Người đã rời nhóm: chỉ bản tải lên trong khoảng là thành viên (FR21, API_GD6 §5.4)
  const readerOf = (t, user, stage) => {
    const rel = relations(t, user);
    if (rel.isRequestedLecturer && stage === 'PROPOSAL') return () => true;
    return versionReader(t, rel);
  };
  const assertStage = (status, stage) => {
    if (stage === 'PROPOSAL') {
      if (!PROPOSAL_STATES.includes(status)) throw conflict('TOPIC_NOT_EDITABLE', 'Chỉ nộp đề cương khi hồ sơ ở trạng thái Nháp hoặc Cần chỉnh sửa');
    } else if (status !== 'IN_PROGRESS') throw conflict('TOPIC_NOT_IN_PROGRESS', 'Chỉ thực hiện được khi đề tài đang thực hiện');
  };
  const assertMilestone = (m, topicId) => {
    if (!m || m.topicId !== topicId) throw notFound('Không tìm thấy mốc');
    if (m.evaluation === 'PASSED') throw conflict('MILESTONE_ALREADY_PASSED', 'Mốc đã Đạt; muốn thay đổi cần mở lại mốc');
  };

  // Bước 3 của §5.2: chạy TRƯỚC multer, chỉ dựa trên :id (người ngoài bị chặn trước khi file vào RAM)
  const precheck = async (user, topicId) => {
    const t = await loadTopic(topicId);
    if (user.role !== 'STUDENT' || !relations(t, user).isMember) throw forbidden();
    if (![...PROPOSAL_STATES, 'IN_PROGRESS'].includes(t.status)) throw conflict('TOPIC_NOT_EDITABLE', 'Hồ sơ không ở trạng thái cho phép nộp tài liệu');
    return { t, cfg: effectiveRoundConfig(t.round.config) };
  };

  const submitIntoTopic = async (o, lock, user, topicId, f, data, action, ip) => {
    assertStage(lock.status, f.stage); // kiểm lại dưới khóa
    let ms = null;
    if (f.milestoneId) {
      ms = await o.findMilestoneForDoc(f.milestoneId);
      assertMilestone(ms, topicId);
    }
    const { max, count } = await o.chainStats(topicId, f.milestoneId ?? null);
    if (count >= DOCUMENT_MAX_VERSIONS) throw conflict('DOCUMENT_VERSION_LIMIT', 'Đã đạt số phiên bản tối đa cho mục này');
    const n = now();
    const row = await o.createDocument({
      topicId, milestoneId: f.milestoneId ?? null, stage: f.stage, version: max + 1, status: 'READY',
      isLate: !!ms && n > ms.dueAt, uploadedById: user.id, uploadedAt: n, ...data,
    });
    await o.audit({
      actorId: user.id, action, entityType: 'Document', entityId: row.id, before: null,
      after: { documentId: row.id, topicId, stage: f.stage, milestoneId: row.milestoneId, version: row.version, kind: row.kind, sizeBytes: row.sizeBytes, isLate: row.isLate }, ip,
    });
    if (ms) { // chỉ bản nộp của mốc (§8.3); đề cương không báo
      await o.notify({ topicId, to: ['advisor'], actorId: user.id, type: 'DOCUMENT_SUBMITTED', key: `DOCUMENT_SUBMITTED:${row.id}`, link: `/de-tai/${topicId}/tai-lieu`, title: (x) => `Nhóm đã nộp bài cho mốc "${ms.name}" – đề tài ${topicName(x)}` });
    }
    return row;
  };

  const commit = async (user, topicId, f, data, action, ip) => {
    const d = await repo.writeDocument(topicId, (o, lock) => submitIntoTopic(o, lock, user, topicId, f, data, action, ip));
    return { document: presentDocument({ ...d, uploadedBy: { id: user.id, fullName: user.fullName } }, true) };
  };

  const uploadToStorage = async (user, topicId, { file, fields }, cfg) => {
    const ext = extOf(file.originalname);
    if (!cfg.allowedFileTypes.includes(ext)) throw unsupported();
    if (file.size > cfg.maxFileSizeMB * 1048576) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'File vượt quá dung lượng cho phép');
    const t = await loadTopic(topicId);
    assertStage(t.status, fields.stage);
    if (fields.milestoneId) assertMilestone(await repo.findMilestoneBrief(fields.milestoneId), topicId);

    const publicId = `${folder}/topics/${topicId}/${randomUUID()}.${ext}`;
    const cleanup = () => Promise.resolve(storage.destroy(publicId)).catch(() => {});
    let r;
    try {
      r = await storage.upload(file.buffer, { publicId });
    } catch (e) {
      logger?.warn({ err: e?.message }, 'Upload kho file lỗi');
      await cleanup();
      throw storageDown();
    }
    if (!r || r.public_id !== publicId || r.type !== 'authenticated' || r.resource_type !== 'raw' || r.bytes !== file.buffer.length) {
      logger?.warn({ publicId, got: r && { public_id: r.public_id, type: r.type, resource_type: r.resource_type, bytes: r.bytes }, expectedBytes: file.buffer.length }, 'Không xác minh được bản tải lên');
      await cleanup();
      throw storageDown();
    }
    return {
      cleanup,
      data: { kind: 'FILE', fileName: sanitizeFileName(file.originalname, ext), mimeType: DOCUMENT_FILE_TYPES[ext], sizeBytes: file.size, publicId },
    };
  };

  const verifyDirectToken = async (user, topicId, uploadToken) => {
    if (!storage?.verifyUploaded || !uploadSecret) throw badRequest('VALIDATION_ERROR', 'Kho lưu trữ không hỗ trợ xác nhận tải lên trực tiếp');
    let p;
    try {
      p = jwt.verify(uploadToken, uploadSecret);
    } catch {
      throw badRequest('VALIDATION_ERROR', 'Mã xác nhận tải lên không hợp lệ hoặc đã hết hạn');
    }
    if (!p || p.purpose !== 'doc_upload' || p.sub !== user.id || p.topicId !== topicId) {
      throw badRequest('VALIDATION_ERROR', 'Mã xác nhận tải lên không hợp lệ');
    }
    await precheck(user, topicId);
    let meta;
    try {
      meta = await storage.verifyUploaded(p.publicId);
    } catch (e) {
      logger?.warn({ err: e?.message }, 'Xác minh file tải lên lỗi');
      throw storageDown();
    }
    if (!meta || meta.bytes <= 0) throw badRequest('VALIDATION_ERROR', 'Chưa nhận được file trên kho lưu trữ, vui lòng thử lại');
    const cleanup = () => Promise.resolve(storage.destroy(p.publicId)).catch(() => {});
    if (meta.bytes > p.maxBytes) {
      await cleanup();
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'File vượt quá dung lượng cho phép');
    }
    if (!headMatches(p.ext, meta.head)) {
      await cleanup();
      throw unsupported();
    }
    return {
      cleanup,
      fields: { stage: p.stage, milestoneId: p.milestoneId ?? undefined },
      data: { kind: 'FILE', fileName: p.fileName, mimeType: DOCUMENT_FILE_TYPES[p.ext], sizeBytes: meta.bytes, publicId: p.publicId },
    };
  };

  const saveDraft = async (user, topicId, f, data, ip) => {
    const row = await repo.writeDocument(topicId, async (o, lock) => {
      assertStage(lock.status, f.stage);
      if (f.milestoneId) assertMilestone(await o.findMilestoneForDoc(f.milestoneId), topicId);
      if ((await o.countDocumentDrafts(topicId)) >= DOCUMENT_DRAFT_MAX_PER_TOPIC) {
        throw conflict('DOCUMENT_DRAFT_LIMIT', `Đã đạt số bản nháp tối đa (${DOCUMENT_DRAFT_MAX_PER_TOPIC})`);
      }
      const created = await o.createDocumentDraft({
        topicId, milestoneId: f.milestoneId ?? null, stage: f.stage, createdById: user.id, ...data,
      });
      await o.audit({
        actorId: user.id, action: 'DOCUMENT_DRAFT_SAVE', entityType: 'DocumentDraft', entityId: created.id, before: null,
        after: { draftId: created.id, topicId, stage: created.stage, milestoneId: created.milestoneId, kind: created.kind, sizeBytes: created.sizeBytes }, ip,
      });
      return created;
    });
    return { draft: presentDocumentDraft(row) };
  };

  const assertActiveMember = async (user, topicId) => {
    const t = await loadTopic(topicId);
    if (user.role !== 'STUDENT' || !relations(t, user).isMember) throw forbidden();
    return t;
  };

  return {
    precheck,

    async upload(user, topicId, { file, fields }, cfg, ip) {
      const { cleanup, data } = await uploadToStorage(user, topicId, { file, fields }, cfg);
      try {
        return await commit(user, topicId, fields, data, 'DOCUMENT_UPLOAD', ip);
      } catch (e) {
        await cleanup();
        throw e;
      }
    },

    // Bước 1 upload trực tiếp (Supabase Storage, tới 50 MB, không đi qua giới hạn 4.5 MB của Vercel)
    async requestUploadUrl(user, topicId, body) {
      const { t, cfg } = await precheck(user, topicId);
      const ext = extOf(body.fileName);
      if (!cfg.allowedFileTypes.includes(ext)) throw unsupported();
      const maxBytes = cfg.maxFileSizeMB * 1048576;
      if (body.sizeBytes > maxBytes) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'File vượt quá dung lượng cho phép');
      assertStage(t.status, body.stage);
      if (body.milestoneId) assertMilestone(await repo.findMilestoneBrief(body.milestoneId), topicId);
      if (!storage?.createSignedUploadUrl || !uploadSecret) return { direct: false };

      const publicId = `${folder}/topics/${topicId}/${randomUUID()}.${ext}`;
      let signed;
      try {
        signed = await storage.createSignedUploadUrl(publicId);
      } catch (e) {
        logger?.warn({ err: e?.message }, 'Tạo link tải lên kho file lỗi');
        throw storageDown();
      }
      const uploadToken = jwt.sign(
        {
          purpose: 'doc_upload', sub: user.id, topicId, publicId, stage: body.stage,
          milestoneId: body.milestoneId ?? null, fileName: sanitizeFileName(body.fileName, ext), ext, maxBytes,
        },
        uploadSecret,
        { expiresIn: 600 },
      );
      return { direct: true, uploadUrl: signed.uploadUrl, uploadToken };
    },

    // Bước 2 upload trực tiếp: xác minh token + kiểm file thực tế trên kho lưu trữ (kích thước + magic bytes) → ghi DB
    async confirmUpload(user, topicId, { uploadToken }, ip) {
      const { cleanup, fields, data } = await verifyDirectToken(user, topicId, uploadToken);
      try {
        return await commit(user, topicId, fields, data, 'DOCUMENT_UPLOAD', ip);
      } catch (e) {
        await cleanup();
        throw e;
      }
    },

    // ---- Bản nháp tài liệu (lưu/sửa/xóa/tải thử/nộp chính thức) ----
    async listDrafts(user, topicId) {
      await assertActiveMember(user, topicId);
      const rows = await repo.listDocumentDrafts(topicId);
      return { items: rows.map(presentDocumentDraft) };
    },

    async uploadDraft(user, topicId, { file, fields }, cfg, ip) {
      const { cleanup, data } = await uploadToStorage(user, topicId, { file, fields }, cfg);
      try {
        return await saveDraft(user, topicId, fields, data, ip);
      } catch (e) {
        await cleanup();
        throw e;
      }
    },

    async confirmDraftUpload(user, topicId, { uploadToken }, ip) {
      const { cleanup, fields, data } = await verifyDirectToken(user, topicId, uploadToken);
      try {
        return await saveDraft(user, topicId, fields, data, ip);
      } catch (e) {
        await cleanup();
        throw e;
      }
    },

    async addDraftLink(user, topicId, body, ip) {
      const { t } = await precheck(user, topicId);
      assertStage(t.status, body.stage);
      if (body.milestoneId) assertMilestone(await repo.findMilestoneBrief(body.milestoneId), topicId);
      return saveDraft(user, topicId, body, { kind: 'LINK', fileName: body.title, externalUrl: body.url }, ip);
    },

    async updateDraft(user, draftId, body, ip) {
      const existing = await repo.findDocumentDraft(draftId);
      if (!existing) throw notFound('Không tìm thấy bản nháp');
      await precheck(user, existing.topicId);
      const updated = await repo.writeDocument(existing.topicId, async (o, lock) => {
        const d = await o.findDocumentDraftTx(draftId);
        if (!d) throw notFound('Không tìm thấy bản nháp');
        const nextStage = body.stage ?? d.stage;
        const nextMilestoneId = body.milestoneId === undefined ? d.milestoneId : body.milestoneId;
        if (nextStage === 'PROPOSAL' && nextMilestoneId) {
          throw badRequest('VALIDATION_ERROR', 'Dữ liệu không hợp lệ', { milestoneId: 'Đề cương không gắn mốc' });
        }
        if (nextStage !== 'PROPOSAL' && !nextMilestoneId) {
          throw badRequest('VALIDATION_ERROR', 'Dữ liệu không hợp lệ', { milestoneId: 'Chọn mốc cho tài liệu' });
        }
        assertStage(lock.status, nextStage);
        if (nextMilestoneId) assertMilestone(await o.findMilestoneForDoc(nextMilestoneId), d.topicId);
        if (body.url !== undefined && d.kind !== 'LINK') {
          throw badRequest('VALIDATION_ERROR', 'Dữ liệu không hợp lệ', { url: 'Không thể đặt đường dẫn cho tài liệu dạng file' });
        }
        let nextFileName = d.fileName;
        if (body.title !== undefined) {
          if (d.kind === 'LINK') nextFileName = body.title;
          else {
            const ext = extOf(d.fileName);
            const raw = ext && !body.title.toLowerCase().endsWith(`.${ext}`) ? `${body.title}.${ext}` : body.title;
            nextFileName = sanitizeFileName(raw, ext);
          }
        }
        const row = await o.updateDocumentDraft(d.id, {
          stage: nextStage,
          milestoneId: nextMilestoneId ?? null,
          fileName: nextFileName,
          ...(body.url !== undefined && { externalUrl: body.url }),
        });
        await o.audit({
          actorId: user.id, action: 'DOCUMENT_DRAFT_UPDATE', entityType: 'DocumentDraft', entityId: row.id,
          before: { stage: d.stage, milestoneId: d.milestoneId, fileName: d.fileName, externalUrl: d.externalUrl },
          after: { stage: row.stage, milestoneId: row.milestoneId, fileName: row.fileName, externalUrl: row.externalUrl }, ip,
        });
        return row;
      });
      return { draft: presentDocumentDraft(updated) };
    },

    async deleteDraft(user, draftId, ip) {
      const existing = await repo.findDocumentDraft(draftId);
      if (!existing) throw notFound('Không tìm thấy bản nháp');
      const t = await assertActiveMember(user, existing.topicId);
      if (TERMINAL_STATES.includes(t.status)) throw conflict('TOPIC_NOT_EDITABLE', 'Không thể xóa bản nháp khi đề tài đã kết thúc');
      const removed = await repo.writeDocument(existing.topicId, async (o, lock) => {
        if (TERMINAL_STATES.includes(lock.status)) throw conflict('TOPIC_NOT_EDITABLE', 'Không thể xóa bản nháp khi đề tài đã kết thúc');
        const d = await o.findDocumentDraftTx(draftId);
        if (!d) throw notFound('Không tìm thấy bản nháp');
        if (!(await o.deleteDocumentDraft(d.id))) throw notFound('Không tìm thấy bản nháp');
        await o.audit({
          actorId: user.id, action: 'DOCUMENT_DRAFT_DELETE', entityType: 'DocumentDraft', entityId: d.id,
          before: { topicId: d.topicId, stage: d.stage, milestoneId: d.milestoneId, kind: d.kind, fileName: d.fileName }, after: null, ip,
        });
        return d;
      });
      if (removed.kind === 'FILE' && removed.publicId) {
        await Promise.resolve(storage.destroy(removed.publicId)).catch((e) => logger?.warn({ err: e?.message, publicId: removed.publicId }, 'Xóa file nháp trên kho lỗi'));
      }
      return null;
    },

    async downloadDraftUrl(user, draftId, ip) {
      const d = await repo.findDocumentDraft(draftId);
      if (!d) throw notFound('Không tìm thấy bản nháp');
      await assertActiveMember(user, d.topicId);
      if (d.kind !== 'FILE' || !d.publicId) throw new AppError(400, 'VALIDATION_ERROR', 'Bản nháp dạng link, mở trực tiếp đường dẫn');
      const expiresAt = new Date(now().getTime() + DOWNLOAD_URL_TTL_SECONDS * 1000);
      let url;
      try {
        url = await storage.signedDownloadUrl(d.publicId, { expiresAt, attachment: true, fileName: d.fileName });
      } catch (e) {
        logger?.warn({ err: e?.message }, 'Không ký được link tải bản nháp');
        throw storageDown();
      }
      await repo.auditNow({ actorId: user.id, action: 'DOCUMENT_DRAFT_DOWNLOAD', entityType: 'DocumentDraft', entityId: d.id, before: null, after: { topicId: d.topicId }, ip });
      return { url, expiresAt: iso(expiresAt) };
    },

    async submitDraft(user, draftId, ip) {
      const existing = await repo.findDocumentDraft(draftId);
      if (!existing) throw notFound('Không tìm thấy bản nháp');
      await precheck(user, existing.topicId);
      const row = await repo.writeDocument(existing.topicId, async (o, lock) => {
        const d = await o.findDocumentDraftTx(draftId);
        if (!d) throw notFound('Không tìm thấy bản nháp');
        const payload = d.kind === 'FILE'
          ? { kind: 'FILE', fileName: d.fileName, mimeType: d.mimeType, sizeBytes: d.sizeBytes, publicId: d.publicId }
          : { kind: 'LINK', fileName: d.fileName, externalUrl: d.externalUrl };
        const created = await submitIntoTopic(
          o, lock, user, d.topicId, { stage: d.stage, milestoneId: d.milestoneId ?? undefined },
          payload, d.kind === 'LINK' ? 'DOCUMENT_LINK' : 'DOCUMENT_UPLOAD', ip,
        );
        if (!(await o.deleteDocumentDraft(d.id))) throw notFound('Không tìm thấy bản nháp');
        return created;
      });
      return { document: presentDocument({ ...row, uploadedBy: { id: user.id, fullName: user.fullName } }, true) };
    },

    async addLink(user, topicId, body, ip) {
      const { t } = await precheck(user, topicId);
      assertStage(t.status, body.stage);
      if (body.milestoneId) assertMilestone(await repo.findMilestoneBrief(body.milestoneId), topicId);
      return commit(user, topicId, body, { kind: 'LINK', fileName: body.title, externalUrl: body.url }, 'DOCUMENT_LINK', ip);
    },

    async list(user, topicId, q) {
      const t = await loadTopic(topicId);
      const can = readerOf(t, user, q.stage);
      if (!can) throw forbidden();
      const rel = relations(t, user);
      const full = canReadExecution(t, rel) || (rel.isRequestedLecturer && q.stage === 'PROPOSAL');
      // Lọc khoảng trước khi tính isLatest: người đã rời không biết có bản mới hơn (m2 reviews/T603-bao-mat-v1.md)
      const rows = (await repo.listDocuments(topicId, q)).filter((d) => full || can(d.uploadedAt));
      const key = (d) => `${d.milestoneId ?? ''}|${d.milestoneId ? '' : d.stage}`;
      const max = new Map();
      for (const d of rows) max.set(key(d), Math.max(max.get(key(d)) ?? 0, d.version));
      const items = rows
        .map((d) => ({ ...presentDocument(d, d.version === max.get(key(d))), ...(!full && { feedbackCount: null }) })) // người đã rời: không lộ nhận xét
        .filter((d) => (!q.stage || d.stage === q.stage) && (q.latestOnly !== 'true' || d.isLatest)); // isLatest tính trên cả chuỗi trước khi lọc stage
      return { items, ...(storage?.createSignedUploadUrl && { directUpload: true }) };
    },

    async downloadUrl(user, id, ip) {
      const d = await repo.findDocument(id);
      if (!d) throw notFound();
      const t = await loadTopic(d.topicId);
      if (!readerOf(t, user, d.stage)?.(d.uploadedAt)) throw forbidden();
      if (d.kind !== 'FILE' || !d.publicId) throw new AppError(400, 'VALIDATION_ERROR', 'Tài liệu dạng link, mở trực tiếp đường dẫn');
      const expiresAt = new Date(now().getTime() + DOWNLOAD_URL_TTL_SECONDS * 1000);
      let url;
      try {
        url = await storage.signedDownloadUrl(d.publicId, { expiresAt, attachment: true, fileName: d.fileName });
      } catch (e) {
        logger?.warn({ err: e?.message }, 'Không ký được link tải');
        throw storageDown();
      }
      // Lịch sử lượt tải (FR24): ghi khi cấp link, là điểm kiểm quyền duy nhất (G30)
      await repo.auditNow({ actorId: user.id, action: 'DOCUMENT_DOWNLOAD', entityType: 'Document', entityId: d.id, before: null, after: { topicId: d.topicId, version: d.version }, ip });
      return { url, expiresAt: iso(expiresAt) };
    },
  };
};
