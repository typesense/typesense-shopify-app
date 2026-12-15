import "./instantsearch.css";
import { readPage } from "../page";
import { priceSource } from "../prices";
import { resultsKind, type SearchKind, tabUserId } from "../analytics";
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
  // a collection page's searches are never counted, and the search page counts each query's first search
  const user = tabUserId();
  const kind: (q: string) => SearchKind = results.collection === null ? resultsKind(user) : () => "collection";
  const adapter = createAdapter(page.config, parentFields(results), resultsPreset(page.config, results.collection), {
    user,
    kind,
  });
  void startResults({
    root,
    page,
    prices: priceSource(page),
    results,
    searchClient: adapter.searchClient,
    optionNames: (limit, filterBy) => optionNames(adapter.typesenseClient, page.config, limit, filterBy, user),
    heldValues: (wanted, filterBy) => heldValues(adapter.typesenseClient, page.config, wanted, filterBy, user),
    facetParent: adapter.facetParent,
    keepColons: adapter.keepColons,
    fail,
    replaced: () => removeThemeResults(document),
  });
}
