import { describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import {
	SYNCABLE_IMAGE_EXTENSIONS,
	createDefaultSettings,
	isSyncableFilePath,
	isSyncableImagePath,
	isSyncableVaultFilePath,
} from "../src/constants";
import { GoogleDriveClient, guessContentType } from "../src/drive/GoogleDriveClient";
import { AuthenticatedHttpClient } from "../src/drive/HttpClient";
import { buildConflictPath, computeMd5 } from "../src/sync/HashUtil";
import { LocalScanner } from "../src/sync/LocalScanner";
import { SyncEngine } from "../src/sync/SyncEngine";
import type {
	BaselineData,
	BaselineEntry,
	DriveClientLike,
	GSyncSettings,
	LocalFileSnapshot,
	LocalVaultPort,
	RawHttpRequester,
	RemoteFileSnapshot,
	StoragePort,
	SyncLogEntry,
} from "../src/types";

function bytesToBuf(bytes: number[]): ArrayBuffer {
	const u8 = new Uint8Array(bytes);
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function makeMockTFile(path: string, mtime: number, size: number): TFile {
	const file = new TFile();
	file.path = path;
	const dot = path.lastIndexOf(".");
	file.extension = dot >= 0 ? path.slice(dot + 1) : "";
	file.stat = { mtime, size, ctime: mtime };
	return file;
}

describe("common image sync support", () => {
	it("recognizes all 8 Obsidian-native image extensions case-insensitively and rejects non-syncable types", () => {
		expect(SYNCABLE_IMAGE_EXTENSIONS).toEqual([
			".png",
			".jpg",
			".jpeg",
			".gif",
			".webp",
			".svg",
			".bmp",
			".avif",
		]);

		for (const ext of SYNCABLE_IMAGE_EXTENSIONS) {
			expect(isSyncableImagePath(`assets/photo${ext}`)).toBe(true);
			expect(isSyncableImagePath(`assets/PHOTO${ext.toUpperCase()}`)).toBe(true);
			expect(isSyncableVaultFilePath(`assets/photo${ext}`)).toBe(true);
			expect(isSyncableFilePath(`assets/photo${ext}`, false)).toBe(true);
		}

		expect(isSyncableImagePath("notes/hello.md")).toBe(false);
		expect(isSyncableVaultFilePath("notes/hello.MD")).toBe(true);
		expect(isSyncableVaultFilePath("files/doc.pdf")).toBe(false);
		expect(isSyncableVaultFilePath("files/video.mp4")).toBe(false);
		expect(isSyncableVaultFilePath("files/archive.zip")).toBe(false);
		expect(isSyncableVaultFilePath("files/favicon.ico")).toBe(false);
	});

	it("infers standard MIME types for all supported image formats", () => {
		expect(guessContentType("a.png")).toBe("image/png");
		expect(guessContentType("A.PNG")).toBe("image/png");
		expect(guessContentType("b.jpg")).toBe("image/jpeg");
		expect(guessContentType("c.jpeg")).toBe("image/jpeg");
		expect(guessContentType("d.gif")).toBe("image/gif");
		expect(guessContentType("e.webp")).toBe("image/webp");
		expect(guessContentType("f.svg")).toBe("image/svg+xml");
		expect(guessContentType("g.bmp")).toBe("image/bmp");
		expect(guessContentType("h.avif")).toBe("image/avif");
	});

	it("scans vault images with LocalScanner and reuses baseline MD5 when mtime and size match", async () => {
		const pngBytes = bytesToBuf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const jpgBytes = bytesToBuf([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
		const mdBytes = bytesToBuf([0x23, 0x20, 0x68, 0x69]);
		const updatedPngBytes = bytesToBuf([0x89, 0x50, 0x4e, 0x47, 0x99, 0x99, 0x99, 0x99]);

		const contentMap = new Map<string, ArrayBuffer>([
			["assets/cover.png", pngBytes],
			["assets/photo.JPG", jpgBytes],
			["notes/readme.md", mdBytes],
			["files/report.pdf", bytesToBuf([0x25, 0x50, 0x44, 0x46])],
		]);

		const coverFile = makeMockTFile("assets/cover.png", 1000, pngBytes.byteLength);
		const photoFile = makeMockTFile("assets/photo.JPG", 2000, jpgBytes.byteLength);
		const noteFile = makeMockTFile("notes/readme.md", 3000, mdBytes.byteLength);
		const pdfFile = makeMockTFile("files/report.pdf", 4000, 4);

		const readBinary = vi.fn(async (file: TFile) => contentMap.get(file.path)!);

		const mockApp = {
			vault: {
				configDir: ".obsidian",
				getFiles: () => [coverFile, photoFile, noteFile, pdfFile],
				readBinary,
				adapter: {
					exists: async () => false,
				},
			},
		} as unknown as App;

		const scanner = new LocalScanner(mockApp);

		const baselineFiles: Record<string, BaselineEntry> = {
			"assets/cover.png": {
				fileId: "f-cover",
				md5: computeMd5(pngBytes),
				localMtime: 1000,
				remoteMtime: "2026-12-03T10:00:00Z",
				size: pngBytes.byteLength,
			},
		};

		// First scan: cover.png hits mtime+size cache; photo.JPG & readme.md compute MD5; report.pdf skipped
		const first = await scanner.listMarkdownSnapshots(() => false, undefined, baselineFiles);
		expect(Array.from(first.files.keys()).sort()).toEqual([
			"assets/cover.png",
			"assets/photo.JPG",
			"notes/readme.md",
		]);
		expect(first.files.get("assets/cover.png")?.md5).toBe(computeMd5(pngBytes));
		expect(readBinary).toHaveBeenCalledTimes(2);
		expect(readBinary.mock.calls.map((c) => c[0].path).sort()).toEqual([
			"assets/photo.JPG",
			"notes/readme.md",
		]);

		// Mutate cover.png mtime (same size, new content) -> cache invalidates and recomputes MD5
		readBinary.mockClear();
		contentMap.set("assets/cover.png", updatedPngBytes);
		coverFile.stat.mtime = 1500;

		const second = await scanner.listMarkdownSnapshots(() => false, undefined, baselineFiles);
		expect(second.files.get("assets/cover.png")?.md5).toBe(computeMd5(updatedPngBytes));
		expect(readBinary).toHaveBeenCalledTimes(3);
	});

	it("uploads new images with image/* Content-Type via GoogleDriveClient", async () => {
		let capturedBodyText = "";
		const rawRequest: RawHttpRequester = vi.fn(async (opts) => {
			if (opts.body instanceof ArrayBuffer) {
				capturedBodyText = new TextDecoder().decode(new Uint8Array(opts.body));
			}
			return {
				status: 200,
				headers: {},
				text: "",
				arrayBuffer: new ArrayBuffer(0),
				json: {
					id: "drive-img-1",
					name: "diagram.webp",
					mimeType: "image/webp",
					md5Checksum: "abc",
					modifiedTime: "2026-12-03T12:00:00Z",
					size: "4",
				},
			};
		});

		const http = new AuthenticatedHttpClient({
			rawRequest,
			tokenProvider: { getValidAccessToken: async () => "tok" },
		});
		const drive = new GoogleDriveClient(http);
		await drive.uploadNewFile("parent-1", "diagram.webp", bytesToBuf([1, 2, 3, 4]));

		expect(capturedBodyText).toContain("Content-Type: image/webp");
	});

	it("performs lossless merge and preserves image extension on conflict copy", async () => {
		const localPng = bytesToBuf([1, 2, 3, 4]);
		const remotePng = bytesToBuf([9, 8, 7, 6]);
		const remoteOnlyWebp = bytesToBuf([5, 5, 5]);
		const conflictDate = new Date(2026, 11, 3, 21, 0, 0);

		expect(buildConflictPath("assets/hero.png", "WorkPC", conflictDate)).toBe(
			"assets/hero.conflict-WorkPC-20261203-210000.png"
		);

		const settings: GSyncSettings = {
			...createDefaultSettings(),
			clientId: "cid",
			clientSecret: "csec",
			remoteRepoPath: "Obsidian-Vault",
			deviceName: "WorkPC",
			auth: {
				status: "authenticated",
				tokens: { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3600_000 },
				remoteFolderId: "root-id",
				boundRemoteRepoPath: "Obsidian-Vault",
			},
		};

		// Existing baseline has only a markdown file (simulating upgrade from md-only version)
		let baseline: BaselineData | null = {
			version: 1,
			folderId: "root-id",
			updatedAt: "2026-12-02T00:00:00Z",
			files: {
				"note.md": {
					fileId: "f-note",
					md5: computeMd5(bytesToBuf([65])),
					localMtime: 100,
					remoteMtime: "2026-12-02T00:00:00Z",
					size: 1,
				},
			},
		};

		const logs: SyncLogEntry[] = [];
		const storage: StoragePort = {
			loadSettings: async () => settings,
			saveSettings: async () => {},
			loadBaseline: async () => baseline,
			saveBaseline: async (b) => {
				baseline = b;
			},
			resetBaseline: async () => {
				baseline = null;
			},
			loadLogs: async () => logs,
			appendLog: async (e) => {
				logs.unshift(e);
				return logs;
			},
			clearLogs: async () => {},
		};

		const localDisk = new Map<string, ArrayBuffer>([
			["note.md", bytesToBuf([65])],
			["assets/hero.png", localPng],
		]);

		const uploadedNames: string[] = [];
		const drive: DriveClientLike = {
			getCurrentUser: async () => ({}),
			resolveOrCreateRepoFolder: async () => ({ folderId: "root-id", created: false, warnings: [] }),
			verifyFolderExists: async () => true,
			listAllMarkdownFiles: async () => ({
				files: new Map<string, RemoteFileSnapshot>([
					[
						"note.md",
						{
							fileId: "f-note",
							relativePath: "note.md",
							md5: computeMd5(bytesToBuf([65])),
							modifiedTime: "2026-12-02T00:00:00Z",
							size: 1,
							parentId: "root-id",
						},
					],
					[
						"assets/hero.png",
						{
							fileId: "f-hero",
							relativePath: "assets/hero.png",
							md5: computeMd5(remotePng),
							modifiedTime: "2026-12-03T10:00:00Z",
							size: remotePng.byteLength,
							parentId: "dir-assets",
						},
					],
					[
						"assets/remote-only.webp",
						{
							fileId: "f-webp",
							relativePath: "assets/remote-only.webp",
							md5: computeMd5(remoteOnlyWebp),
							modifiedTime: "2026-12-03T10:00:00Z",
							size: remoteOnlyWebp.byteLength,
							parentId: "dir-assets",
						},
					],
				]),
				folderIdCache: new Map([["assets", "dir-assets"]]),
				warnings: [],
			}),
			ensureFolderPath: async () => "dir-assets",
			uploadNewFile: async (_parentId, name, content) => {
				uploadedNames.push(name);
				return {
					id: `uploaded-${name}`,
					name,
					md5Checksum: computeMd5(content),
					modifiedTime: "2026-12-03T12:00:00Z",
				};
			},
			updateFileContent: async () => ({
				id: "u",
				name: "u",
				modifiedTime: "2026-12-03T12:00:00Z",
			}),
			downloadFile: async (id) => (id === "f-hero" ? remotePng : remoteOnlyWebp),
			trashFile: async () => {},
		};

		const localVault: LocalVaultPort = {
			listMarkdownSnapshots: async () => ({
				files: new Map<string, LocalFileSnapshot>([
					[
						"note.md",
						{
							relativePath: "note.md",
							md5: computeMd5(bytesToBuf([65])),
							mtime: 100,
							size: 1,
						},
					],
					[
						"assets/hero.png",
						{
							relativePath: "assets/hero.png",
							md5: computeMd5(localPng),
							mtime: 200,
							size: localPng.byteLength,
						},
					],
				]),
				warnings: [],
			}),
			readFileBinary: async (p) => localDisk.get(p)!,
			writeFileBinary: async (p, c) => {
				localDisk.set(p, c);
				return { relativePath: p, md5: computeMd5(c), mtime: 300, size: c.byteLength };
			},
			createFileBinary: async (p, c) => {
				localDisk.set(p, c);
				return { relativePath: p, md5: computeMd5(c), mtime: 300, size: c.byteLength };
			},
			trashFile: async () => {},
			exists: async (p) => localDisk.has(p),
		};

		const engine = new SyncEngine({
			getSettings: () => settings,
			saveSettings: async () => {},
			storage,
			tokenProvider: { getValidAccessToken: async () => "tok" },
			drive,
			localVault,
			now: () => conflictDate,
		});

		const res = await engine.runSync("manual");
		expect(res.executed).toBe(true);
		expect(res.logEntry?.counts?.downloaded).toBe(1);
		expect(res.logEntry?.counts?.conflicts).toBe(1);
		expect(localDisk.has("assets/remote-only.webp")).toBe(true);
		expect(localDisk.has("assets/hero.conflict-WorkPC-20261203-210000.png")).toBe(true);
		expect(uploadedNames).toEqual(["hero.conflict-WorkPC-20261203-210000.png"]);
		expect(computeMd5(localDisk.get("assets/hero.png")!)).toBe(computeMd5(remotePng));
		expect(baseline?.files["assets/remote-only.webp"]?.fileId).toBe("f-webp");
		expect(baseline?.files["assets/hero.conflict-WorkPC-20261203-210000.png"]?.fileId).toBe(
			"uploaded-hero.conflict-WorkPC-20261203-210000.png"
		);
	});
});
