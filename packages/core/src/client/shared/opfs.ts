import { ScramjetClient } from "@client/index";
import {
	encodeURIComponent,
	String_startsWith,
	drain,
} from "@/shared/snapshot";
import { Arguments, Returns, Type } from "@client/webidl";

export const enabled = (client: ScramjetClient, self: Self) =>
	"StorageManager" in self && "FileSystemHandle" in self;

export default function (client: ScramjetClient) {
	const scopeName = () => encodeURIComponent(client.scopeOrigin);
	const isOpaqueOrigin = (): boolean =>
		client.sandboxedOrigin ||
		String_startsWith(client.originKey, "about-opaque://");
	const isScopedRoot = (handle: FileSystemHandle): boolean => {
		if (client.box.scopedOpfsRoots.has(handle)) return true;
		const nHandle = new client.native.FileSystemHandle(handle);
		return nHandle.kind === "directory" && nHandle.name === scopeName();
	};

	client.Intercept(
		class extends StorageManager {
			@Arguments()
			@Returns("Promise<FileSystemDirectoryHandle>")
			async getDirectory(): Promise<FileSystemDirectoryHandle> {
				if (isOpaqueOrigin()) {
					// Brand-check receiver before rejecting with SecurityError.
					await super.persisted();
					throw client.errors.domException("SecurityError", {
						execute: "getDirectory",
						on: "StorageManager",
						detail: "Storage directory access is denied for opaque origins.",
					});
				}
				const root = await super.getDirectory();
				// through the native rather than off the handle. `FileSystemDirectory
				// Handle.prototype.getDirectoryHandle` is page-writable, and it is
				// the only thing between the page and the *unscoped* root it was
				// just handed: replacing it with `function () { return this; }` made
				// `getDirectory()` resolve to the real origin root, and from there
				// every other proxied site's tree is a `for await` away
				const directory = await new client.native.FileSystemDirectoryHandle(
					root,
				).getDirectoryHandle(scopeName(), { create: true });
				client.box.scopedOpfsRoots.add(directory);

				return directory;
			}
		},
	);

	client.Intercept(
		class extends FileSystemHandle {
			@Type("USVString")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- calls super.name on every non-tracked path
			get name(): string {
				// the scoped directory stands in for the origin's root, and a root's
				// name is the empty string (including handles cloned via IDB/postMessage).
				if (client.box.scopedOpfsRoots.has(this)) return "";
				const native = super.name;
				if (super.kind === "directory" && native === scopeName()) return "";

				return native;
			}

			@Arguments("optional any")
			@Returns("Promise<undefined>")
			async remove(options?: { recursive?: boolean }): Promise<void> {
				void super.name;
				if (!isScopedRoot(this)) {
					return new client.native.FileSystemHandle(this).remove(options);
				}
				// Removing the OPFS root with `{ recursive: true }` clears its
				// contents without deleting the scoped root directory itself.
				const recursive = !!options?.recursive;
				const nDir = new client.native.FileSystemDirectoryHandle(this);
				const names: string[] = [];
				const iter = nDir.keys();
				while (true) {
					// eslint-disable-next-line no-await-in-loop
					const step = await iter.next();
					if (step.done) break;
					names[names.length] = step.value;
				}
				if (names.length > 0 && !recursive) {
					throw client.errors.domException("InvalidModificationError", {
						execute: "remove",
						on: "FileSystemHandle",
						detail: "The directory is not empty.",
					});
				}
				for (const entryName of drain(names)) {
					// eslint-disable-next-line no-await-in-loop
					await nDir.removeEntry(entryName, { recursive: true });
				}
			}
		},
	);
}
