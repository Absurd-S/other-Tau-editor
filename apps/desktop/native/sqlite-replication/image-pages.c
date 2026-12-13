#include <sqlite3.c>

// Follow sqlite3_serialize's pager view, including uncheckpointed WAL frames.
int tau_image_pages(sqlite3 *db, unsigned first, unsigned char *out, size_t length){
  int rc = SQLITE_OK;
  sqlite3_mutex_enter(db->mutex);
  Btree *tree = db->aDb[0].pBt;
  if( !tree || !first || sqlite3BtreeTxnState(tree)!=SQLITE_TXN_READ ){
    rc = SQLITE_MISUSE;
  }else{
    sqlite3BtreeEnter(tree);
    Pager *pager = sqlite3BtreePager(tree);
    int size = sqlite3BtreeGetPageSize(tree);
    if( !length || length%size || (sqlite3_uint64)first-1+length/size>sqlite3BtreeLastPage(tree) ){
      rc = SQLITE_RANGE;
    }
    while( rc==SQLITE_OK && length ){
      if( first==PENDING_BYTE/size+1 ){
        memset(out, 0, size);
      }else{
        DbPage *page = 0;
        rc = sqlite3PagerGet(pager, first, &page, 0);
        if( rc!=SQLITE_OK ) break;
        memcpy(out, sqlite3PagerGetData(page), size);
        sqlite3PagerUnref(page);
      }
      first++;
      out += size;
      length -= size;
    }
    sqlite3BtreeLeave(tree);
  }
  sqlite3_mutex_leave(db->mutex);
  return rc;
}
