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

// Inspect a small WAL transaction before COMMIT. Spilled frames and vacuum
// can change the final image independently of the remaining dirty list.
int tau_pending_pages(sqlite3 *db, unsigned size, unsigned char *out, size_t length){
  int count = 0;
#ifndef SQLITE_OMIT_WAL
  sqlite3_mutex_enter(db->mutex);
  Btree *tree = db->aDb[0].pBt;
  if( tree && !db->autoCommit && sqlite3BtreeTxnState(tree)==SQLITE_TXN_WRITE ){
    sqlite3BtreeEnter(tree);
    Pager *pager = sqlite3BtreePager(tree);
    Wal *wal = pager->pWal;
    if( wal && wal->writeLock && wal->hdr.mxFrame==walIndexHdr(wal)->mxFrame
     && pager->eState==PAGER_WRITER_CACHEMOD && size==(unsigned)sqlite3BtreeGetPageSize(tree)
     && !IfNotOmitAV(tree->pBt->bDoTruncate)
     && !IfNotOmitAV(tree->pBt->autoVacuum && !tree->pBt->incrVacuum)
    ){
      for(PgHdr *p=pager->pPCache->pDirty; p; p=p->pDirtyNext){
        if( p->pgno>pager->dbSize || length<size+4 ){
          count = 0;
          break;
        }
        put32bits(out, p->pgno);
        memcpy(out+4, p->pData, size);
        if( p->pgno==1 ){
          PgHdr copy = *p;
          copy.pData = out+4;
          pager_write_changecounter(&copy);
        }
        out += size+4;
        length -= size+4;
        count++;
      }
    }
    sqlite3BtreeLeave(tree);
  }
  sqlite3_mutex_leave(db->mutex);
#endif
  return count;
}
