-- Bản nháp tài liệu: bảng riêng cho phép nhóm sửa/xóa trước khi nộp chính thức sang bảng Document bất biến.
-- CreateTable
CREATE TABLE "DocumentDraft" (
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "milestoneId" TEXT,
    "stage" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'FILE',
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "publicId" TEXT,
    "externalUrl" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "DocumentDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DocumentDraft_publicId_key" ON "DocumentDraft"("publicId");

-- CreateIndex
CREATE INDEX "DocumentDraft_topicId_stage_idx" ON "DocumentDraft"("topicId", "stage");

-- CreateIndex
CREATE INDEX "DocumentDraft_milestoneId_idx" ON "DocumentDraft"("milestoneId");

-- AddForeignKey
ALTER TABLE "DocumentDraft" ADD CONSTRAINT "DocumentDraft_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentDraft" ADD CONSTRAINT "DocumentDraft_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentDraft" ADD CONSTRAINT "DocumentDraft_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Ràng buộc kiểm tra dữ liệu khớp bảng Document
ALTER TABLE "DocumentDraft" ADD CONSTRAINT document_draft_kind_ck CHECK ((kind = 'FILE' AND "publicId" IS NOT NULL AND "externalUrl" IS NULL) OR (kind = 'LINK' AND "externalUrl" IS NOT NULL AND "publicId" IS NULL));
ALTER TABLE "DocumentDraft" ADD CONSTRAINT document_draft_stage_ck CHECK (stage IN ('PROPOSAL','MIDTERM','FINAL','OTHER') AND ((stage = 'PROPOSAL') = ("milestoneId" IS NULL)));

-- NFR03: bật RLS cho bảng mới trong schema public
ALTER TABLE "DocumentDraft" ENABLE ROW LEVEL SECURITY;
