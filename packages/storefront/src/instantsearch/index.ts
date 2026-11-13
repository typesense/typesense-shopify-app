import "./instantsearch.css";
import { readPage } from "../page";
import { createAdapter, optionNames } from "./adapter";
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
  const adapter = createAdapter(page.config);
  void startResults({
    root,
    page,
    results,
    searchClient: adapter.searchClient,
    optionNames: (limit, filterBy) => optionNames(adapter.typesenseClient, page.config, limit, filterBy),
    fail,
    replaced: () => removeThemeResults(document),
  });
}
