package com.txiong.tau_mobile

import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

abstract class TauBaseActionTileService(
  private val actionUri: String,
  private val requestCode: Int,
) : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    qsTile?.let { tile ->
      tile.state = Tile.STATE_INACTIVE
      tile.updateTile()
    }
  }

  override fun onClick() {
    super.onClick()
    if (isLocked) unlockAndRun { launchAction() } else launchAction()
  }

  private fun launchAction() {
    if (Build.VERSION.SDK_INT >= 34) {
      startActivityAndCollapse(TauWidgetStore.actionPendingIntent(this, actionUri, requestCode))
    } else {
      @Suppress("DEPRECATION")
      startActivityAndCollapse(TauWidgetStore.actionIntent(this, actionUri))
    }
  }
}

class TauVoiceTileService : TauBaseActionTileService("tau://action/voice", 2301)

class TauTodoTileService : TauBaseActionTileService("tau://action/todo/new", 2302)
