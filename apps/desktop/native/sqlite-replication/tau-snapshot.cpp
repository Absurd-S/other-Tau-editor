extern "C" int tau_image_pages(sqlite3*, unsigned, unsigned char*, size_t);

// Read pages through a pinned SQLite reader, never through the database file
// directly. The private pager can stage changes but cannot write or commit.
namespace TauSnapshot {
struct File {
	sqlite3_file base;
	sqlite3* reader;
	int page;
	sqlite3_int64 size;
	unsigned char* scratch;
};
static thread_local const char* pending = nullptr;

static int Close(sqlite3_file* file) {
	auto* f = reinterpret_cast<File*>(file);
	sqlite3_free(f->scratch);
	return sqlite3_close(f->reader);
}

static int Read(sqlite3_file* file, void* buffer, int length, sqlite3_int64 offset) {
	auto* f = reinterpret_cast<File*>(file);
	if (offset < 0 || length <= 0) return SQLITE_IOERR_READ;
	auto* output = static_cast<unsigned char*>(buffer);
	while (length > 0 && offset < f->size) {
		const unsigned page = static_cast<unsigned>(offset / f->page) + 1;
		const int start = offset % f->page;
		const int n = std::min(length, f->page - start);
		auto* dest = n == f->page ? output : f->scratch;
		int rc = tau_image_pages(f->reader, page, dest, f->page);
		if (rc != SQLITE_OK) return SQLITE_IOERR_READ;
		// The reader already resolves WAL frames. No journal belongs to the branch.
		if (page == 1) dest[18] = dest[19] = 1;
		if (dest != output) memcpy(output, dest + start, n);
		length -= n;
		output += n;
		offset += n;
	}
	if (length == 0) return SQLITE_OK;
	memset(output, 0, length);
	return SQLITE_IOERR_SHORT_READ;
}

static const sqlite3_io_methods methods = {
	1, Close, Read,
	[](sqlite3_file*, const void*, int, sqlite3_int64){ return SQLITE_READONLY; },
	[](sqlite3_file*, sqlite3_int64){ return SQLITE_READONLY; },
	[](sqlite3_file*, int){ return SQLITE_OK; },
	[](sqlite3_file* f, sqlite3_int64* n){ *n = reinterpret_cast<File*>(f)->size; return SQLITE_OK; },
	[](sqlite3_file*, int){ return SQLITE_OK; },
	[](sqlite3_file*, int){ return SQLITE_OK; },
	[](sqlite3_file*, int* held){ *held = 0; return SQLITE_OK; },
	[](sqlite3_file*, int, void*){ return SQLITE_NOTFOUND; },
	[](sqlite3_file*){ return 4096; },
	[](sqlite3_file*){ return 0; },
	nullptr, nullptr, nullptr, nullptr, nullptr, nullptr
};

static int Open(sqlite3_vfs*, const char*, sqlite3_file* file, int flags, int* out) {
	file->pMethods = nullptr;
	if (!pending || !(flags & SQLITE_OPEN_MAIN_DB)) return SQLITE_CANTOPEN;
	const char* path = pending;
	pending = nullptr;
	auto* f = reinterpret_cast<File*>(file);
	f->scratch = nullptr;
	int rc = sqlite3_open_v2(path, &f->reader, SQLITE_OPEN_READONLY | SQLITE_OPEN_PRIVATECACHE, nullptr);
	if (rc == SQLITE_OK) rc = sqlite3_exec(f->reader, "BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1", nullptr, nullptr, nullptr);
	auto read = [&](const char* sql) -> sqlite3_int64 {
		if (rc != SQLITE_OK) return 0;
		sqlite3_stmt* st = nullptr;
		rc = sqlite3_prepare_v2(f->reader, sql, -1, &st, nullptr);
		sqlite3_int64 value = 0;
		if (rc == SQLITE_OK) {
			if (sqlite3_step(st) != SQLITE_ROW) rc = SQLITE_IOERR_READ;
			else value = sqlite3_column_int64(st, 0);
		}
		sqlite3_finalize(st);
		return value;
	};
	f->page = static_cast<int>(read("PRAGMA main.page_size"));
	f->size = read("PRAGMA main.page_count") * f->page;
	if (rc == SQLITE_OK && (f->page < 512 || f->page > 65536 || f->size <= 0)) rc = SQLITE_NOTADB;
	if (rc == SQLITE_OK && !(f->scratch = static_cast<unsigned char*>(sqlite3_malloc(f->page)))) rc = SQLITE_NOMEM;
	if (rc != SQLITE_OK) { Close(file); return rc; }
	file->pMethods = &methods;
	if (out) *out = flags;
	return SQLITE_OK;
}

static int Connect(sqlite3** result, int flags) {
	static sqlite3_vfs vfs;
	static std::once_flag once;
	std::call_once(once, [](){
		vfs = *sqlite3_vfs_find(nullptr);
		vfs.pNext = nullptr;
		vfs.zName = "tau-private-pager";
		vfs.szOsFile = sizeof(File);
		vfs.xOpen = Open;
		vfs.xAccess = [](sqlite3_vfs*,const char*,int,int* exists){ *exists = 0; return SQLITE_OK; };
		vfs.xDelete = [](sqlite3_vfs*,const char*,int){ return SQLITE_READONLY; };
		sqlite3_vfs_register(&vfs, 0);
	});
	return sqlite3_open_v2("tau-private-pager", result, flags, vfs.zName);
}
}
