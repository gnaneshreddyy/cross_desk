import { prisma } from "../../shared/prisma.js";
import { contentFromYjsState } from "../documents/document-state.js";
import { writeAuditLog } from "../../shared/audit.js";

export async function createVersion(
  documentId: string,
  userId: string,
  yjsState: Uint8Array,
  options: { skipIfUnchanged?: boolean } = {}
) {
  const content = contentFromYjsState(yjsState);

  const created = await prisma.$transaction(async (tx) => {
    // The lock makes numbering safe when two servers snapshot the same file at once.
    await tx.$queryRaw`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;
    const document = await tx.document.findUniqueOrThrow({
      where: { id: documentId },
      select: { roomId: true, versions: { orderBy: { versionNumber: "desc" }, take: 1 } }
    });
    const latest = document.versions[0];
    if (options.skipIfUnchanged && latest?.content === content) {
      return undefined;
    }

    const version = await tx.documentVersion.create({
      data: {
        documentId,
        versionNumber: (latest?.versionNumber ?? 0) + 1,
        content,
        yjsState: Buffer.from(yjsState),
        createdBy: userId
      }
    });
    return { version, roomId: document.roomId };
  });

  if (!created) {
    return undefined;
  }

  await writeAuditLog({
    actorId: userId,
    roomId: created.roomId,
    documentId,
    action: "version.created",
    metadata: { versionNumber: created.version.versionNumber }
  });

  return created.version;
}

export async function getVersionContent(documentId: string, versionId: string) {
  const version = await prisma.documentVersion.findFirstOrThrow({ where: { id: versionId, documentId } });
  return version.content;
}
