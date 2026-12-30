// Exercises the parser shipped with the actual scheduled worker bundle in Deno.
import { DOMParser } from './app.bundle.js'

Deno.test('bundled parser reads PubMed-style XML and nested source text', () => {
  const xml = '<PubmedArticleSet><PubmedArticle><PMID>123</PMID><Abstract><AbstractText Label="RESULTS">Outcome <b>improved</b></AbstractText></Abstract></PubmedArticle></PubmedArticleSet>'
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  if (doc.querySelector('PMID')?.textContent !== '123') throw new Error('PMID missing')
  const result = doc.querySelector('Abstract AbstractText')
  if (result?.getAttribute('Label') !== 'RESULTS' || result.textContent !== 'Outcome improved') throw new Error('Results not parsed')
})
