import type { ActionResult, ComposeInput, ReplyComposer } from "./types.js";

/**
 * Deterministic reply writer used when the language model is unavailable, and in tests.
 * Writes simple Roman Urdu so it is readable aloud by any TTS voice.
 */
export class TemplateReplyComposer implements ReplyComposer {
  async compose(input: ComposeInput): Promise<string> {
    if (input.clarificationQuestion) return input.clarificationQuestion;
    if (input.results.length === 0) return HELP_TEXT;
    return input.results.map(describe).join(" ");
  }
}

export const HELP_TEXT =
  "Assalam o alaikum! Mujhe voice note bhejein: sale, kharcha ya udhaar likhwayein, staff ko kaam dein, ya hisaab poochein. Misal: 'Aaj 5000 ki sale hui'.";

const TXN_WORDS: Record<string, string> = {
  sale: "sale",
  purchase: "khareedari",
  expense: "kharcha",
  income: "aamdani",
  credit_sale: "udhaar diya",
  credit_purchase: "udhaar liya",
  payment_received: "wasooli",
  payment_made: "adaigi",
};

function describe(r: ActionResult): string {
  const d = r.details as Record<string, string | number | undefined>;
  if (!r.ok) return `Maazrat, ye kaam nahi ho saka: ${r.error ?? "masla"}.`;
  switch (r.action) {
    case "record_transaction": {
      const who = d.party ? ` ${d.party}` : "";
      const bal = d.party_balance ? ` Baqaya: ${d.party_balance}.` : "";
      const stock = d.stock_now ? ` Stock: ${d.stock_now}.` : "";
      const low = d.low_stock_warning ? " Stock kam hai!" : "";
      return `${d.amount}${who} ${TXN_WORDS[String(d.txn_type)] ?? ""} likh liya.${bal}${stock}${low}`;
    }
    case "assign_task":
      return `Kaam #${d.task_number} ${d.assignee} ko de diya: ${d.title}.`;
    case "complete_task":
      return `Kaam #${d.task_number} mukammal: ${d.title}.`;
    case "task_assigned_to_you":
      return `${d.assigned_by} ne aap ko kaam #${d.task_number} diya hai: ${d.title}.${d.due ? ` Waqt: ${d.due}.` : ""} Mukammal hone par voice note bhejein.`;
    case "task_completed_by_staff":
      return `${d.done_by} ne kaam #${d.task_number} mukammal kar diya: ${d.title}.`;
    case "task_reminder":
      return `Yaad dihani: kaam #${d.task_number} "${d.title}" ka waqt ${d.due} hai.`;
    case "daily_summary": {
      const low = Array.isArray(r.details.running_low) && r.details.running_low.length ? ` Kam stock: ${(r.details.running_low as string[]).join(", ")}.` : "";
      return `Aaj ka hisaab: sale ${d.sales}, kharcha ${d.expenses}, munafa ${d.profit}, cash ${d.net_cash}. Lene hain ${d.total_dues_to_collect}.${low}`;
    }
    case "update_stock":
      return `${d.item} ka stock ab ${d.stock_now ?? ""}.${d.low_stock_warning ? " Stock kam hai!" : ""}${d.low_stock_alert_at ? ` ${d.low_stock_alert_at} par yaad dilaya jayega.` : ""}`;
    case "set_party_phone":
      return `${d.party} ka number ${d.phone} save kar liya.`;
    case "remind_payment":
      return `${d.party} ko ${d.amount_due} ki yaad dihani bhej di.`;
    case "cancel_task":
      return `Kaam #${d.task_number} cancel kar diya.`;
    case "report":
      return String(d.spoken ?? "Report tayyar hai.");
    case "add_member":
      return `${d.name} ko team mein shamil kar liya.`;
    case "remove_member":
      return `${d.name} ko team se hata diya.`;
    case "undo_last":
      return `Pichla kaam wapas le liya (${d.undone} tabdeeliyan).`;
    case "register_business":
      return `Mubarak ho! ${d.business} register ho gaya. Ab voice note se hisaab likhwayein.`;
    case "set_preference":
      return "Theek hai, tabdeeli kar di.";
    default:
      return HELP_TEXT;
  }
}
