import "./autocomplete.css";
import { attachAutocomplete } from "./autocomplete";
import { textOf } from "./format";
import { installHooks } from "./hooks";
import { readPage } from "./page";
import { priceSource } from "./prices";
import { search } from "./search";

installHooks();
const page = readPage(document);
if (page !== null) {
  const context = {
    page,
    moneyFormat: textOf(page.money_format),
    prices: priceSource(page),
    search: (q: string, signal: AbortSignal) => search(page.config, q, page.sold_out, signal),
  };
  for (const input of document.querySelectorAll(page.input_selector)) {
    if (input instanceof HTMLInputElement) {
      attachAutocomplete(input, context);
    }
  }
}
