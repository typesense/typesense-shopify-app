import "./instantsearch.css";
import { readPage } from "../page";
import { priceSource } from "../prices";
import { createAdapter, heldValues, optionNames, resultsPreset } from "./adapter";
import { parentFields } from "./filters";
import { ROOT_ELEMENT_ID, readResultsPage, removeThemeResults, showThemeResults } from "./page";
import { startResults } from "./results";

const root = document.getElementById(ROOT_ELEMENT_ID);
// the app embed writes the config, the results block writes the rest
const page = readPage(document);
const results = readResultsPage(document);
const fail = () => showThemeResults(document);
if (root === null || page === null || results === null) {
  fail();
} else {
  const adapter = createAdapter(page.config, parentFields(results), resultsPreset(page.config, results.collection));
  void startResults({
    root,
    page,
    prices: priceSource(page),
    results,
    searchClient: adapter.searchClient,
    optionNames: (limit, filterBy) => optionNames(adapter.typesenseClient, page.config, limit, filterBy),
    heldValues: (wanted, filterBy) => heldValues(adapter.typesenseClient, page.config, wanted, filterBy),
    facetParent: adapter.facetParent,
    keepColons: adapter.keepColons,
    fail,
    replaced: () => removeThemeResults(document),
  });
}
