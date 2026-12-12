// 复习统计页（screen）。入口在闪卡主页概览卡。

import { FlashcardStatsPage } from "../FlashcardStatsPage";
import { flashcardTranslator } from "../i18n";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { definePage, useNavigator } from "../../../router";

function FlashcardStatsScreen() {
  const navigator = useNavigator();
  return (
    <FlashcardStatsPage
      onBack={() => navigator.goBack("ui")}
      onOpenReview={() => navigator.push("flashcardReview", { deckId: -1 })}
      onOpenCustomReview={sessionId => navigator.push("flashcardReview", { deckId: -2, sessionId })}
      onEditCard={(deckId, cardId) => navigator.push("flashcardCardEdit", { deckId, cardId })}
      onAiDiagnose={
        MOBILE_AI_ENABLED
          ? ({ retentionPct, leechCount }) => {
              const prompt = flashcardTranslator.t("diagnosis.promptMobile", {
                retention: retentionPct != null ? `${retentionPct}%` : "—",
                leeches: leechCount,
              });
              navigator.push("aiChat", {
                sessionId: crypto.randomUUID(),
                isNew: "1",
                prompt,
              });
            }
          : undefined
      }
    />
  );
}

export default definePage({
  key: "flashcardStats",
  match: "single",
  params: {},
  component: FlashcardStatsScreen,
});
