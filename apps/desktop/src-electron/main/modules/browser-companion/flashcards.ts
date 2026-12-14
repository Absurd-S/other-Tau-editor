/**
 * 浏览器伴读直接创建闪卡：复用 FlashcardTable，自动附带网页结构化出处锚点 sourceAnchor。
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Descendant } from "slate";
import type { ParagraphElement } from "@tau/editor/api";
import type {
  CompanionFlashcardCreateParams,
  CompanionFlashcardCreateResult,
  CompanionFlashcardDecksResult,
} from "@tau/shared/browser-companion";
import { buildDeckTree, getDeckAncestors } from "@tau/shared/flashcard-schedule";
import { expandFlashcardDraft } from "@tau/shared/flashcard-variants";
import { isFlashcardWebUrl, type FlashcardSourceAnchor } from "@tau/shared/flashcard-source-anchor";
import { parseClozeTextSegments } from "@tau/shared/flashcard-cloze";
import type Database from "better-sqlite3";
import databaseModule from "../database";
import { broadcastDatabaseChange } from "../database-notifications";
import type { CreateFlashcardInput } from "@/types";
import { prepareReplicaQuestionInput } from "../content-runtime/question-input";
import FlashcardTable from "../tables/flashcard";

function currentDatabase() {
  const db = databaseModule.getCurrentDatabase();
  if (!db?.open) throw new Error("Tau 还没有打开知识库");
  return db;
}

function resolveWebSourceAnchor(
  db: Database.Database,
  url: string,
  title: string,
  contextText: string
): FlashcardSourceAnchor {
  const trimmedTitle = title.slice(0, 120);
  const excerpt = contextText.slice(0, 240);
  try {
    const clip = db
      .prepare("SELECT id, title FROM web_clip WHERE url = ? ORDER BY update_time DESC LIMIT 1")
      .get(url) as { id?: number; title?: string | null } | undefined;
    if (clip && typeof clip.id === "number" && clip.id > 0) {
      return {
        kind: "material",
        materialKind: "web-clip",
        materialId: clip.id,
        title: (clip.title?.trim() || trimmedTitle).slice(0, 120),
        excerpt,
      };
    }
  } catch {
    // 无 web_clip 表或查询失败时回退为 web-url 锚点
  }
  return {
    kind: "web-url",
    url,
    title: trimmedTitle,
    excerpt,
  };
}

function textToPromptNodes(text: string): Descendant[] {
  return [{ type: "paragraph", children: [{ type: "formatted", text }] }] as Descendant[];
}

function buildClozeNodes(contextText: string, selectedText: string): Descendant[] {
  const ctx = contextText.trim();
  const sel = selectedText.trim();
  const hasExplicitBlank = /\{\{(?:c[1-6]::|blank:)/.test(sel);
  const raw = hasExplicitBlank
    ? sel
    : ctx && ctx !== sel && ctx.includes(sel)
      ? `${ctx.slice(0, ctx.indexOf(sel))}{{c1::${sel}}}${ctx.slice(ctx.indexOf(sel) + sel.length)}`
      : `{{c1::${sel}}}`;
  const segments = parseClozeTextSegments(raw);
  const children: ParagraphElement["children"] = [];
  for (const seg of segments) {
    if (seg.kind === "text") {
      if (seg.text) children.push({ type: "formatted", text: seg.text });
    } else {
      const answer = seg.answer ?? seg.text;
      children.push({
        type: "flashcard-blank",
        blankId: randomUUID(),
        answer,
        placeholder: seg.placeholder ?? "",
        alternativeAnswers: [],
        group: seg.group ?? 1,
        children: [{ type: "formatted", text: answer }],
      });
    }
  }
  if (children.length === 0) children.push({ type: "formatted", text: sel });
  return [{ type: "paragraph", children }];
}

export function listCompanionFlashcardDecks(): CompanionFlashcardDecksResult {
  const db = currentDatabase();
  const decks = FlashcardTable.listDecks(db);
  const tree = buildDeckTree(decks);
  return {
    connectionId: databaseModule.commandConnection(basename(db.name)).connectionId,
    decks: tree.map(node => ({
      id: node.deck.id,
      name: node.deck.name,
      path: getDeckAncestors(decks, node.deck.id)
        .map(d => d.name)
        .join(" / "),
      emoji: node.deck.emoji || "🧠",
    })),
  };
}

export async function createCompanionFlashcard(
  raw: unknown
): Promise<CompanionFlashcardCreateResult> {
  const params = (raw ?? {}) as Partial<CompanionFlashcardCreateParams>;
  const text = typeof params.text === "string" ? params.text.trim() : "";
  const url = typeof params.url === "string" ? params.url.trim() : "";
  const title = typeof params.title === "string" && params.title.trim() ? params.title.trim() : url;
  if (!text) throw new Error("制卡选区内容不能为空");
  if (!isFlashcardWebUrl(url)) throw new Error("网页来源链接必须为 HTTP 或 HTTPS");

  const db = currentDatabase();
  const connectionId = databaseModule.commandConnection(basename(db.name)).connectionId;
  const check = () => {
    if (
      params.connectionId !== connectionId ||
      !db.open ||
      databaseModule.getCurrentDatabase() !== db ||
      databaseModule.commandConnection(basename(db.name)).connectionId !== connectionId
    )
      throw new Error("资料库已切换，请重新选择闪卡卡组");
  };
  check();
  const decks = FlashcardTable.listDecks(db);
  const selected =
    params.deckId === undefined ? decks[0] : decks.find(deck => deck.id === params.deckId);
  if (!selected && params.deckId !== undefined) throw new Error("闪卡卡组不存在，请重新选择");

  const mode = params.mode === "reversible" ? "reversible" : params.mode === "qa" ? "qa" : "cloze";
  const contextText =
    typeof params.contextText === "string" && params.contextText.trim()
      ? params.contextText.trim()
      : text;
  const sourceAnchor = resolveWebSourceAnchor(db, url, title, contextText);

  const input: Omit<CreateFlashcardInput, "deckId"> = {
    type: mode === "cloze" ? "cloze" : "qa",
    prompt: mode === "cloze" ? buildClozeNodes(contextText, text) : textToPromptNodes(text),
    data: {
      sourceAnchor,
      ...(mode !== "cloze" ? { answer: params.answer?.trim() || contextText } : {}),
    },
    difficulty: "standard",
  };
  const drafts = expandFlashcardDraft(input, {
    reversible: mode === "reversible",
    textToNodes: textToPromptNodes,
    plainText: () => text,
  });
  const prepared: Omit<CreateFlashcardInput, "deckId">[] = [];
  for (const draft of drafts)
    prepared.push(await prepareReplicaQuestionInput(db, "flashcards", draft, false, check));
  const { targetDeck, cards } = db.transaction(() => {
    check();
    const targetDeck = selected
      ? FlashcardTable.getDeck(db, selected.id)
      : (FlashcardTable.listDecks(db)[0] ??
        FlashcardTable.createDeck(db, {
          name: "伴读闪卡",
          description: "来自浏览器伴读划词创建的闪卡",
          emoji: "🌐",
        }));
    if (!targetDeck) throw new Error("闪卡卡组不存在，请重新选择");
    const cards = FlashcardTable.createFlashcards(db, {
      cards: prepared.map(card => ({ ...card, deckId: targetDeck.id })),
    });
    return { targetDeck, cards };
  })();
  const firstCardId = cards[0].id;
  const createdCount = cards.length;

  broadcastDatabaseChange("flashcards:changed", basename(db.name));
  return {
    connectionId,
    cardId: firstCardId,
    deckId: targetDeck.id,
    deckName: targetDeck.name,
    createdCount,
  };
}
