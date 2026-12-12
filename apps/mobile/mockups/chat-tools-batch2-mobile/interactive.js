// 第二批交互演示：Diff 审批流转 + 全量 Diff 抽屉切换、撤销待办、HTTP 请求体展开/复制、读图全屏预览。
(function () {
  // 1. 正文 Diff 审批卡与全量 Diff 抽屉（场景 1 帧 1）
  const diffApproval = document.getElementById("demo-diff-approval");
  const diffResult = document.getElementById("demo-diff-result");
  const diffReply = document.getElementById("demo-diff-reply");
  const diffResTitle = document.getElementById("demo-diff-res-title");
  const diffApply = document.getElementById("demo-diff-apply");
  const diffUndo = document.getElementById("demo-diff-undo");
  const diffScrim = document.getElementById("demo-diff-scrim");
  const diffSheet = document.getElementById("demo-diff-sheet");
  const openDiffBtns = [
    document.getElementById("demo-open-diff-sheet"),
    document.getElementById("demo-res-open-diff"),
  ].filter(Boolean);
  const closeDiffBtn = document.getElementById("demo-close-diff-sheet");
  const modeHunks = document.getElementById("demo-diff-mode-hunks");
  const modeFull = document.getElementById("demo-diff-mode-full");

  function setDiffSheetOpen(open) {
    if (!diffScrim || !diffSheet) return;
    diffScrim.style.display = open ? "block" : "none";
    diffSheet.style.display = open ? "block" : "none";
  }

  openDiffBtns.forEach(btn => btn.addEventListener("click", () => setDiffSheetOpen(true)));
  if (closeDiffBtn) closeDiffBtn.addEventListener("click", () => setDiffSheetOpen(false));
  if (diffScrim) diffScrim.addEventListener("click", () => setDiffSheetOpen(false));

  document.querySelectorAll("[data-diff-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-diff-mode");
      document.querySelectorAll("[data-diff-mode]").forEach(el => {
        el.classList.toggle("on", el === btn);
      });
      if (modeHunks && modeFull) {
        modeHunks.style.display = mode === "hunks" ? "block" : "none";
        modeFull.style.display = mode === "full" ? "block" : "none";
      }
      const panel = diffSheet?.querySelector(".diff-sheet-panel");
      if (panel) panel.scrollTop = 0;
    });
  });

  if (diffApply && diffApproval && diffResult && diffReply) {
    diffApply.addEventListener("click", () => {
      diffApproval.style.display = "none";
      diffResult.style.display = "block";
      diffReply.style.display = "block";
    });
  }

  if (diffUndo && diffApproval && diffResult && diffReply && diffResTitle) {
    let undone = false;
    diffUndo.addEventListener("click", () => {
      if (!undone) {
        undone = true;
        diffResTitle.textContent = "已撤销正文修改";
        diffUndo.textContent = "重新演示";
        diffUndo.classList.remove("del");
      } else {
        undone = false;
        diffResTitle.textContent = "已修改正文";
        diffUndo.textContent = "撤销修改";
        diffUndo.classList.add("del");
        diffResult.style.display = "none";
        diffReply.style.display = "none";
        diffApproval.style.display = "block";
      }
    });
  }

  // 2. 撤销待办操作演示（场景 2 帧 6）
  const undoApproval = document.getElementById("demo-undo-approval");
  const undoResult = document.getElementById("demo-undo-result");
  const undoReply = document.getElementById("demo-undo-reply");
  const undoConfirm = document.getElementById("demo-undo-confirm");
  if (undoConfirm && undoApproval && undoResult && undoReply) {
    undoConfirm.addEventListener("click", () => {
      undoApproval.style.display = "none";
      undoResult.style.display = "block";
      undoReply.style.display = "block";
    });
  }

  // 3. http_fetch POST 请求体展开/收起（场景 3 帧 2）
  const bodyToggle = document.getElementById("demo-http-body-toggle");
  const bodyPre = document.getElementById("demo-http-body-pre");
  if (bodyToggle && bodyPre) {
    bodyToggle.addEventListener("click", () => {
      const expanded = bodyPre.classList.toggle("expanded");
      bodyToggle.textContent = expanded ? "收起" : "展开全部";
    });
  }

  // 4. http_fetch 复制响应反馈（场景 3 帧 3）
  const copyBtn = document.getElementById("demo-http-copy");
  if (copyBtn) {
    let timer = null;
    copyBtn.addEventListener("click", () => {
      const prev = copyBtn.innerHTML;
      copyBtn.textContent = "已复制";
      clearTimeout(timer);
      timer = setTimeout(() => {
        copyBtn.innerHTML = prev;
      }, 1400);
    });
  }

  // 5. read_image 抽屉内点击图片放大（场景 4 帧 2）
  const openLb = document.getElementById("demo-open-lightbox");
  const closeLb = document.getElementById("demo-close-lightbox");
  const lightbox = document.getElementById("demo-img-lightbox");
  if (openLb && lightbox) {
    openLb.addEventListener("click", () => lightbox.classList.add("open"));
  }
  if (closeLb && lightbox) {
    closeLb.addEventListener("click", () => lightbox.classList.remove("open"));
  }
})();
