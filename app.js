const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const normalize = value => String(value ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim();
const state = {records: [], speakers: new Set(), topics: new Set(), formats: new Set(), page: 0, request: 0, facets: null, expandedSeries: new Set(), indexSize: null};
const pageSize = 20;
let timer;
const searchCache = new Map();
let config = {...window.TORAH_SEARCH_CONFIG};
try { const stored = JSON.parse(localStorage.getItem('torah-search-config')); if (stored) config = {...config,...stored}; } catch {}
const online = () => Boolean(config.appId && config.apiKey && config.indexName);
const synonymGroups = window.TORAH_TRANSLITERATIONS || [];
const aliasEntries = synonymGroups.flatMap(g=>g.map(alias=>[literalWords(alias),g[0]])).sort((a,b)=>b[0].length-a[0].length);
function tokens(text) {
  const words=literalWords(text), result=[];
  for(let i=0;i<words.length;) {
    const entry=aliasEntries.find(([parts])=>parts.every((w,j)=>words[i+j]===w));
    if(entry) {result.push(...entry[1].split(' '));i+=entry[0].length;}
    else result.push(words[i++]);
  }
  return result;
}
function spellingMatch(value,query) {
  const words=tokens(value);
  return tokens(query).every(t=>words.some(w=>w.startsWith(t)));
}
function hasSpellingAlias(query) {
  const words=literalWords(query);
  return aliasEntries.some(([parts])=>words.some((_,i)=>parts.every((w,j)=>words[i+j]===w)));
}
// Remove conversational scaffolding, not negations or words inside quotes.
const queryFillers = new Set(('a an the how what which who when where why is are was were do does did can could would should i me my we our you your please find show tell about of on in at to for from with and or classes class talks talk lectures lecture articles article').split(' '));
function literalWords(text) { return normalize(text).replace(/[^a-z0-9\u0590-\u05ff]+/g,' ').trim().split(/\s+/).filter(Boolean); }
function queryPlan(raw) {
  const source=String(raw||'').replace(/[“”]/g,'"');
  const pieces=source.split(/("[^"]+")/g).filter(Boolean);
  const phrases=pieces.filter(p=>p.startsWith('"')&&p.endsWith('"')).map(p=>literalWords(p.slice(1,-1)).join(' ')).filter(Boolean);
  const unquotedWords=p=>literalWords(p.replace(/\b(what|who|where|when|why|how)['’]s\b/gi,'$1 is'));
  const meaningful=pieces.filter(p=>!p.startsWith('"')).flatMap(unquotedWords).filter(w=>!queryFillers.has(w));
  const filterFillers=phrases.length>0||meaningful.length>0;
  const processed=pieces.map(p=>{
    if(p.startsWith('"')&&p.endsWith('"')) return '"'+literalWords(p.slice(1,-1)).join(' ')+'"';
    return unquotedWords(p).filter(w=>!filterFillers||!queryFillers.has(w)).join(' ');
  }).filter(Boolean).join(' ');
  return {query:processed,phrases,keywords:tokens(processed)};
}
function searchFields(r) { return [r.title,...r.speakers,...r.topics,r.series,r.description].map(v=>literalWords(v).join(' ')); }
function matchesPhrases(r,plan) {
  const fields=searchFields(r);
  return plan.phrases.every(p=>fields.some(f=>(' '+f+' ').includes(' '+p+' ')));
}
function relevanceScore(r,plan) {
  if(!plan.keywords.length) return 0;
  const fields=[[r.title,8],[r.topics.join(' '),7],[r.speakers.join(' '),8],[r.series,5],[r.description,1]];
  const phrase=plan.keywords.join(' ');
  return fields.reduce((score,[value,weight])=>{
    const words=tokens(value),text=words.join(' ');
    const matched=plan.keywords.filter(t=>words.some(w=>w.startsWith(t))).length;
    const exact=plan.keywords.filter(t=>words.includes(t)).length;
    const adjacent=plan.keywords.length>1&&(' '+text+' ').includes(' '+phrase+' ');
    return score+(matched+exact*2)*weight+(adjacent?weight*4:0);
  },0);
}
// Keep paths as filter values so identical leaf names remain distinct.
const topicTree = window.TORAH_TOPIC_TREE || {};
const topicSeparator = ' › ';
function topicPath(id) {
  const names = [];
  for (let node = topicTree[id]; node; node = topicTree[node.parent]) names.unshift(node.name);
  return names.join(topicSeparator);
}
const pathsByName = new Map();
for (const [id, node] of Object.entries(topicTree)) {
  const paths = pathsByName.get(normalize(node.name)) || [];
  paths.push(topicPath(id));
  pathsByName.set(normalize(node.name), paths);
}
function recordTopicPaths(r, verifiedIds) {
  const paths = new Set(verifiedIds.filter(id => topicTree[id]).map(topicPath));
  for (const name of r.topics) {
    if ([...paths].some(path => path.split(topicSeparator).at(-1) === name)) continue;
    const candidates = pathsByName.get(normalize(name)) || [];
    if (candidates.length === 1) paths.add(candidates[0]);
    else paths.add('Other topics' + topicSeparator + name);
  }
  return [...paths];
}
function browseTopics(paths, term) {
  const root = new Map();
  for (const path of paths) {
    let children = root;
    let prefix = [];
    for (const name of path.split(topicSeparator)) {
      prefix.push(name);
      if (!children.has(name)) children.set(name, {path: prefix.join(topicSeparator), children: new Map()});
      children = children.get(name).children;
    }
  }
  const button = (path, label) => `<button type="button" class="facet-option" data-facet="topics" data-value="${escapeHtml(path)}">${escapeHtml(label)}</button>`;
  function branch(nodes) {
    return [...nodes].sort(([a],[b]) => a.localeCompare(b)).map(([name, {path, children}]) => {
      if (term) {
        const found = spellingMatch(path, term) && !state.topics.has(path);
        return (found ? button(path, path) : '') + branch(children);
      }
      const selected = state.topics.has(path);
      if (!children.size) return selected ? '' : button(path, name);
      return `<details><summary>${escapeHtml(name)}</summary><div>${selected ? '' : button(path, 'All ' + name)}${branch(children)}</div></details>`;
    }).join('');
  }
  return branch(root) || '<span class="status">No matches</span>';
}
function record(item) {
  const array = value => Array.isArray(value) ? value : value ? [value] : [];
  // Older Algolia uploads may lack media fields. Match verified bundled links
  // by stable objectID or the original class URL, never by a guessed filename.
  const bundled = state.recordByID ?
    (state.recordByID.get(item.objectID) || state.recordByURL.get(item.url) || {}) :
    (state.records.find(r => (item.objectID && r.objectID === item.objectID) || (item.url && r.url === item.url)) || {});
  const normalized = {
    ...item,
    series: item.series || bundled.series || '',
    series_id: item.series_id || bundled.series_id || '',
    series_url: item.series_url || bundled.series_url || '',
    audio_url: item.audio_url || item.audioUrl || item['url of audio'] || bundled.audio_url || '',
    video_url: item.video_url || item.videoUrl || item['url of video'] || bundled.video_url || '',
    speakers: array(item.speakers), topics: array(item.topics), formats: array(item.formats)
  };
  const labels = {article: 'Article', audio: 'Audio', video: 'Video', 'source sheet': 'Source sheet'};
  const formats = new Set(normalized.formats.map(v => labels[normalize(v)] || v));
  if (url(normalized.audio_url)) formats.add('Audio');
  if (url(normalized.video_url)) formats.add('Video');
  if (normalize(item.content_type) === 'article') formats.add('Article');
  normalized.formats = [...formats];
  normalized.topicPaths = recordTopicPaths(normalized, item.topic_ids || bundled.topic_ids || []);
  return normalized;
}
function url(value) {try {const u = new URL(value);return u.protocol === 'https:' && ['torahinmotion.org','www.torahinmotion.org','youtu.be','youtube.com','www.youtube.com','vimeo.com','www.vimeo.com','player.vimeo.com'].includes(u.hostname) ? u.href : '';} catch {return '';}}
function highlight(value) {
  const terms = [...new Set(queryPlan($('#query').value).keywords)].sort((a,b) => b.length-a.length);
  if (!terms.length) return escapeHtml(value);
  const pattern = new RegExp('('+terms.join('|')+')','gi');
  return String(value ?? '').split(pattern).map((part,i) => i%2 ? '<mark>'+escapeHtml(part)+'</mark>' : escapeHtml(part)).join('');
}
function active() {return Boolean($('#query').value.trim() || $('#date-from').value || $('#date-to').value || state.speakers.size || state.topics.size || state.formats.size);}
function updateCollapsedFilters() {
  const panel = $('#collapsed-filters');
  const selections = [];
  for (const key of ['speakers', 'topics', 'formats']) {
    for (const value of state[key]) selections.push({key, value, label: value});
  }
  for (const side of ['from', 'to']) {
    const value = $('#date-' + side).value;
    if (value) selections.push({key: side, value, label: (side === 'from' ? 'From ' : 'To ') + value});
  }
  panel.hidden = !$('#filter-controls').hidden || !selections.length;
  panel.innerHTML = selections.map(({key, value, label}) =>
    `<button type="button" data-key="${key}" data-value="${escapeHtml(value)}" aria-label="Remove ${escapeHtml(label)}">${escapeHtml(label)} ×</button>`
  ).join('');
}
function updateControls() {
  updateCollapsedFilters();
  $('#clear-filters').hidden = !active();
  $('#clear-dates').hidden = !$('#date-from').value && !$('#date-to').value;
  $('#clear-from').hidden = !$('#date-from').value;
  $('#clear-to').hidden = !$('#date-to').value;
  for (const [key,prefix] of [['speakers','speaker'],['topics','tag']]) {
    $('#'+prefix+'-selected').innerHTML = [...state[key]].map(v => `<span class="selected-facet">${escapeHtml(v)}<button type="button" data-remove="${key}" data-value="${escapeHtml(v)}" aria-label="Remove ${escapeHtml(v)}">×</button></span>`).join('');
  }
  $('#format-options').innerHTML = ['Article','Audio','Video'].map(v => `<button type="button" class="format-option${state.formats.has(v)?' is-selected':''}" data-format="${v}" aria-pressed="${state.formats.has(v)}">${v.toLowerCase()}</button>`).join('');
}
function renderFacet(key,prefix) {
  const term = normalize($('#'+prefix+'-search').value);
  const values = state.facets?.[key] ? Object.keys(state.facets[key]) : [...new Set(state.records.flatMap(r => r[key]))];
  if (key === 'topics') {
    const paths = state.facets?.topicPaths || (state.facets?.topics ? values : state.records.flatMap(r => r.topicPaths || r.topics));
    $('#tag-options').innerHTML = browseTopics(new Set(paths), term);
    return;
  }
  const matches = values.filter(v => !state[key].has(v) && (!term || spellingMatch(v,term))).sort((a,b) => a.localeCompare(b));
  $('#'+prefix+'-options').innerHTML = matches.length ? matches.map(v => `<button class="facet-option" type="button" data-facet="${key}" data-value="${escapeHtml(v)}">${escapeHtml(v)}</button>`).join('') : '<span class="status">No matches</span>';
}
function refreshFacets() {renderFacet('speakers','speaker');renderFacet('topics','tag');}
function matchesFilters(r) {
  const from = $('#date-from').value, to = $('#date-to').value;
  const topicMatch = !state.topics.size || (r.topicPaths || r.topics).some(path =>
    [...state.topics].some(selected => path === selected || path.startsWith(selected + topicSeparator)));
  return topicMatch && ['speakers','formats'].every(k => !state[k].size || r[k].some(v => state[k].has(v))) &&
    (!from || Boolean(r.date && r.date >= from)) && (!to || Boolean(r.date && r.date <= to));
}
function localMatches() {
  const plan=queryPlan($('#query').value);
  return state.records.map(r=>{
    const words=searchFields(r).flatMap(tokens);
    const match=plan.keywords.every(t=>words.some(w=>w.startsWith(t)))&&matchesPhrases(r,plan);
    return {...r,_match:match,_score:relevanceScore(r,plan)};
  }).filter(r=>r._match&&matchesFilters(r))
    .sort((a,b)=>b._score-a._score||(b.date||'').localeCompare(a.date||''));
}
function audioDownload(value) {
  try {
    const source=new URL(value);
    if(source.protocol!=='https:'||!['torahinmotion.org','www.torahinmotion.org'].includes(source.hostname)||!source.pathname.startsWith('/system/files/')) return null;
    const filename=decodeURIComponent(source.pathname.slice('/system/files/'.length));
    if(!filename||!filename.toLowerCase().endsWith('.mp3')||/[\\/\x00-\x1f]/.test(filename)) return null;
    return {href:'/download-audio/'+encodeURIComponent(filename),filename};
  } catch {return null;}
}
function mediaAction([label,href,icon,download],title) {
  if(download) return `<a class="format-action download-action" href="${escapeHtml(download.href)}" download="${escapeHtml(download.filename)}" aria-label="${escapeHtml('Download audio: '+title+' (MP3)')}"><svg class="download-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg><span>Download audio</span><span class="file-type">MP3</span></a>`;
  return `<a class="format-action" href="${escapeHtml(href)}" target="_blank" rel="noopener" aria-label="${escapeHtml(label+': '+title)}"><span aria-hidden="true">${icon}</span>${label}<span aria-hidden="true">→</span></a>`;
}
function resultCard(r) {
  const link = url(r.url);
  const date = r.date ? new Date(r.date.slice(0,10)+'T12:00:00') : null;
  const displayDate = date && !Number.isNaN(+date) ? date.toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'}) : '';
  const actions = [];
  if (isArticle(r) && link) actions.push(['Read article',link,'▤']);
  const download=audioDownload(r.audio_url);
  if (url(r.audio_url)) actions.push(['Listen',url(r.audio_url),'♫']);
  if (download) actions.push(['Download audio',download.href,'',download]);
  if (url(r.video_url)) actions.push(['Watch video',url(r.video_url),'▶']);
  if (!actions.length && link) actions.push(['View class',link,'↗']);
  return `<article class="class-card"><div class="class-card-content">
    <h3>${link?`<a href="${escapeHtml(link)}" target="_blank" rel="noopener">${highlight(r.title)}</a>`:highlight(r.title)}</h3>
    <div class="speaker">${escapeHtml(r.speakers.join(' · '))}</div>
    <div class="class-date">${escapeHtml(displayDate)}</div>
    ${r.topics.length ? `<div class="tags" aria-label="Topics">${escapeHtml(r.topics.join(' · '))}</div>` : ''}
    ${r.description ? `<p>${highlight(r.description)}</p>` : ''}
    </div><div class="format-actions">${actions.map(action=>mediaAction(action,r.title)).join('')}</div></article>`;
}
function groupResults(matches) {
  const groups = [], series = new Map();
  const seen = new Set();
  for (const r of matches) {
    const identity = r.objectID || r.url;
    if (identity && seen.has(identity)) continue;
    if (identity) seen.add(identity);
    const title = String(r.series || '').trim();
    if (!title) { groups.push({type: 'item', record: r}); continue; }
    const key = r.series_id ? 'id:'+r.series_id : normalize(title);
    if (!series.has(key)) {
      const group = {type: 'series', key, title: title.replace(/^e-TiM:\s*/i,''), parts: []};
      series.set(key, group); groups.push(group);
    }
    series.get(key).parts.push(r);
  }
  const part = r => {
    if (typeof r.part_number === 'number' && Number.isFinite(r.part_number)) return r.part_number;
    const match = String(r.title || '').match(/\bpart\s+(\d+(?:\.\d+)?)/i);
    return match ? Number(match[1]) : Infinity;
  };
  for (const group of series.values()) {
    group.parts.sort((a,b) => {
      const ap=part(a), bp=part(b);
      if (ap !== bp) return ap < bp ? -1 : 1;
      return (a.date||'').localeCompare(b.date||'') || String(a.title).localeCompare(String(b.title));
    });
  }
  return groups;
}
function isArticle(r) {
  return normalize(r.content_type) === 'article' || (r.formats || []).includes('Article');
}
function quantity(n, singular, plural) {
  return n.toLocaleString() + ' ' + (n === 1 ? singular : plural);
}
function recordCounts(records, matching = false) {
  const articles = records.filter(isArticle).length;
  return [
    quantity(records.length - articles, matching ? 'matching class' : 'class', matching ? 'matching classes' : 'classes'),
    quantity(articles, matching ? 'matching article' : 'article', matching ? 'matching articles' : 'articles')
  ];
}
function seriesCard(group) {
  const speakers = [...new Set(group.parts.flatMap(r => r.speakers))];
  return `<details class="series-result" data-series="${escapeHtml(group.key)}" ${state.expandedSeries.has(group.key)?'open':''}>
    <summary><span class="series-summary"><span class="series-label">Program · ${recordCounts(group.parts, true).filter(label => !label.startsWith('0 ')).join(' and ')}</span><span class="series-title">${highlight(group.title)}</span><span class="series-speakers">${escapeHtml(speakers.join(' · '))}</span><span class="series-toggle"><span class="when-closed">Show matching items</span><span class="when-open">Hide matching items</span></span></span></summary>
    <div class="series-parts">${active()?'<p class="series-note">Only parts matching your search and filters are shown. The prototype may not contain the complete program.</p>':'<p class="series-note">Parts available in this prototype, in order. This may not be the complete program.</p>'}${group.parts.map(resultCard).join('')}</div>
  </details>`;
}
function results(matches) {
  const order = $('#result-sort').value;
  // First encounter sets program position. groupResults orders its children independently.
  const chronological = order === 'newest' || order === 'oldest';
  const ordered = chronological ? [...matches].sort((a, b) => {
    if (!a.date || !b.date) return Number(!a.date) - Number(!b.date);
    return order === 'newest' ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date);
  }) : matches;
  const groups = groupResults(ordered);
  const pages = Math.ceil(groups.length/pageSize);
  state.page = Math.max(0,Math.min(state.page,pages-1));
  const visible = groups.slice(state.page*pageSize,(state.page+1)*pageSize);
  const seriesCount = groups.filter(g => g.type==='series').length;
  const records = groups.flatMap(g => g.type === 'series' ? g.parts : [g.record]);
  const standaloneClasses = groups.filter(g => g.type === 'item' && !isArticle(g.record)).length;
  $('#status').hidden = true;
  $('#results-heading').textContent = 'Search results';
  $('#result-count').textContent = recordCounts(records).join(' · ') + ' — ' +
    quantity(seriesCount, 'program', 'programs') + ' · ' +
    quantity(standaloneClasses, 'standalone class', 'standalone classes');
  $('#class-list').innerHTML = visible.length ? visible.map(g => g.type==='series'?seriesCard(g):resultCard(g.record)).join('') : '<div class="empty"><h3>No matches found</h3><p>Try broadening your search or clearing a filter.</p></div>';
  const start = Math.max(0,Math.min(state.page-2,pages-5));
  $('#pagination').innerHTML = pages > 1 ? `${state.page?`<button data-page="${state.page-1}" aria-label="Previous page">←</button>`:''}${Array.from({length:Math.min(5,pages)},(_,i) => start+i).map(p => `<button data-page="${p}" ${p===state.page?'aria-current="page"':''}>${p+1}</button>`).join('')}${state.page<pages-1?`<button data-page="${state.page+1}" aria-label="Next page">→</button>`:''}` : '';
}
async function searchAlgolia(params) {
  if (!/^[a-zA-Z0-9]+$/.test(config.appId)) throw Error('Check your Algolia Application ID.');
  const response = await fetch(`https://${config.appId}-dsn.algolia.net/1/indexes/${encodeURIComponent(config.indexName)}/query`, {method:'POST',headers:{'Content-Type':'application/json','X-Algolia-Application-Id':config.appId,'X-Algolia-API-Key':config.apiKey},body:JSON.stringify(params)});
  if (!response.ok) throw Error(response.status===403?'Algolia rejected the search key. Check its search permission and index restriction.':response.status===404?'Algolia index not found. Check the index name in settings.':'Algolia search failed. Check that speakers, topics, and formats are enabled for faceting.');
  return response.json();
}
function rankSearchHits(hits, query) {
  if (!query.trim()) return hits.sort((a,b) => (b.date||'').localeCompare(a.date||'') || String(a.objectID).localeCompare(String(b.objectID)));
  const plan=queryPlan(query);
  const rank = r => {
    const info=r._rankingInfo||{};
    return [info.nbTypos||0,-(info.words||0),-(info.filters||0),info.proximityDistance||0,info.firstMatchedWord||0,-(info.nbExactWords||0),-(info.userScore||0)];
  };
  return hits.sort((a,b) => {
    const ar=rank(a),br=rank(b);
    if(ar[0]!==br[0]) return ar[0]-br[0];
    const relevance=relevanceScore(b,plan)-relevanceScore(a,plan);
    if(relevance) return relevance;
    for(let i=0;i<ar.length;i++) if(ar[i]!==br[i]) return ar[i]-br[i];
    return (b.date||'').localeCompare(a.date||'') || String(a.objectID).localeCompare(String(b.objectID));
  });
}
async function fetchCompleteSearch(params) {
  const first=await searchAlgolia({...params,page:0});
  let hits=[...first.hits];
  for(let page=1;page<first.nbPages;page++) {
    const next=await searchAlgolia({...params,page});hits.push(...next.hits);
  }
  if(hits.length>=first.nbHits) return hits;
  // Each uploaded record belongs to a numeric partition of at most 500 items.
  // Retrieve disjoint partitions to avoid Algolia's global pagination ceiling.
  // Numeric filters do not require attributesForFaceting to be configured.
  const partitions=[...new Set(state.records.map(r=>r.search_partition).filter(Number.isInteger))].sort((a,b)=>a-b);
  if(!partitions.length) throw Error('This index exceeds its retrieval limit. Upload the expanded records.json to enable complete search.');
  hits=[];
  for(const partition of partitions) {
    const result=await searchAlgolia({...params,numericFilters:[`search_partition=${partition}`],page:0});
    const subset=[...result.hits];
    for(let page=1;page<result.nbPages;page++) {
      const next=await searchAlgolia({...params,numericFilters:[`search_partition=${partition}`],page});subset.push(...next.hits);
    }
    if(subset.length<result.nbHits) throw Error('An index partition exceeds its retrieval limit. Re-upload the expanded records.json.');
    hits.push(...subset);
  }
  const unique=[...new Map(hits.map(r=>[r.objectID||r.url,r])).values()];
  if(unique.length<first.nbHits) throw Error('The index and bundled dataset are out of sync. Upload the matching expanded records.json to retrieve all results.');
  return rankSearchHits(unique,params.query);
}
async function getSearchMatches(query) {
  // Cache per connection and text query, so adjusting filters is immediate.
  // Filters use actual returned fields, even if the index has no facet setup.
  const key = JSON.stringify([config,query]);
  const cached = searchCache.get(key);
  if (cached && Date.now()-cached.time < 60000) return cached.promise;
  const promise = (async () => {
    const plan=queryPlan(query);
    const params = {query:plan.query,typoTolerance:true,minWordSizefor1Typo:5,minWordSizefor2Typos:8,hitsPerPage:1000,getRankingInfo:true,
      advancedSyntax:true,advancedSyntaxFeatures:['exactPhrase'],removeWordsIfNoResults:'none',removeStopWords:false};
    let hits=await fetchCompleteSearch(params);
    // The prototype can use aliases without an Algolia write key. Reuse the
    // complete cached catalog for spelling matches; retain Algolia typo hits.
    // Quoted phrases stay literal and are checked below.
    if(query.trim() && hasSpellingAlias(plan.query)) {
      const catalog=await getSearchMatches('');
      const aliases=catalog.filter(r=>spellingMatch(searchFields(r).join(' '),plan.query)&&matchesPhrases(r,plan));
      hits=[...new Map([...hits,...aliases].map(r=>[r.objectID,r])).values()];
    }
    return rankSearchHits(hits.map(record).filter(r=>matchesPhrases(r,plan)),query);
  })();
  searchCache.set(key,{time:Date.now(),promise});
  if (searchCache.size>10) searchCache.delete(searchCache.keys().next().value);
  try { return await promise; } catch(error) {searchCache.delete(key);throw error;}
}
function updateConnectionStatus() {
  let text = online() ? `Algolia · ${config.indexName}` : `${state.records.length.toLocaleString()} public sample records · Local demo · Connect Algolia in settings`;
  if (online() && state.indexSize !== null) {
    text += ` · ${state.indexSize.toLocaleString()} records in index`;
    if (state.indexSize < state.records.length) text += ` · Expanded prototype has ${state.records.length.toLocaleString()}; upload the new records file to include them.`;
  }
  $('#connection-status').textContent = text;
}
function hideIdleResults() {
  $('#search-results').hidden=true;
  $('#result-count').textContent='';
  $('#class-list').innerHTML='';
  $('#pagination').innerHTML='';
  $('#status').hidden=true;
  state.page=0;
}
async function run() {
  const request = ++state.request;
  updateControls();
  if (!active()) { hideIdleResults(); return; }
  $('#search-results').hidden=false;
  $('#status').hidden = true;$('#status').classList.remove('error');
  updateConnectionStatus();
  const from = $('#date-from').value, to = $('#date-to').value;
  try {
    if (from && to && from > to) throw Error('The start date must be on or before the end date.');
    if (online()) {
      $('#result-count').textContent = 'Searching…';
      const hits = await getSearchMatches($('#query').value);
      if (request !== state.request) return;
      results(hits.filter(matchesFilters));
    } else {
      results(localMatches());
    }
  } catch(error) {
    if (request !== state.request) return;
    $('#status').hidden = false;$('#status').classList.add('error');$('#status').textContent = error.message || 'Unable to load search results.';
    $('#result-count').textContent = 'Search unavailable';$('#class-list').innerHTML = '';$('#pagination').innerHTML = '';
  }
}
async function loadOnlineFacets() {
  const identity = JSON.stringify(config);
  state.facets = null;
  if (!online()) {refreshFacets();return;}
  try {
    const hits = await getSearchMatches('');
    if (JSON.stringify(config)!==identity) return;
    state.indexSize=hits.length;
    updateConnectionStatus();
    state.facets = {speakers:{},topics:{},topicPaths: [...new Set(hits.flatMap(r => r.topicPaths || r.topics))]};
    for (const hit of hits) for (const field of ['speakers','topics']) for (const value of hit[field]) {
      state.facets[field][value] = (state.facets[field][value]||0)+1;
    }
    refreshFacets();
  } catch { /* Main search displays failures; bundled options remain available. */ }
}
function changed() {state.page=0;run();}
function clearAll() {
  $('#result-sort').value='relevance';
  $('#query').value='';$('#date-from').value='';$('#date-to').value='';
  for (const key of ['speakers','topics','formats']) state[key].clear();
  $('#speaker-search').value='';$('#tag-search').value='';refreshFacets();changed();$('#query').focus();
}
$('#class-list').addEventListener('toggle',event => {
  const detail = event.target;
  if (!detail.matches('details[data-series]')) return;
  detail.open ? state.expandedSeries.add(detail.dataset.series) : state.expandedSeries.delete(detail.dataset.series);
}, true);
$('#query').addEventListener('input',() => {clearTimeout(timer);if(!active())changed();else timer=setTimeout(changed,180);});
$('#search-form').addEventListener('submit',e => {e.preventDefault();clearTimeout(timer);changed();});
for (const [key,prefix] of [['speakers','speaker'],['topics','tag']]) {
  $('#'+prefix+'-search').addEventListener('input',() => renderFacet(key,prefix));
  // Safari may blur the search input on pointer-down before firing click.
  // Preserve focus so the focus-within dropdown stays visible until selection.
  $('#'+prefix+'-options').addEventListener('pointerdown',e => {
    if (e.target.closest('[data-facet],summary')) e.preventDefault();
  });
  $('#'+prefix+'-options').addEventListener('click',e => {
    const b=e.target.closest('[data-facet]');if(!b)return;
    state[key].add(b.dataset.value);$('#'+prefix+'-search').value='';renderFacet(key,prefix);changed();$('#'+prefix+'-search').focus();
  });
  $('#'+prefix+'-selected').addEventListener('click',e => {const b=e.target.closest('[data-remove]');if(!b)return;state[key].delete(b.dataset.value);renderFacet(key,prefix);changed();$('#'+prefix+'-search').focus();});
  $('#'+prefix+'-search').addEventListener('keydown',e => {if(e.key==='Escape'){$('#'+prefix+'-search').blur();}if(e.key==='ArrowDown'){e.preventDefault();$('#'+prefix+'-options :is(summary,button)')?.focus();}});
  $('#'+prefix+'-options').addEventListener('keydown',e => {const buttons=[...$('#'+prefix+'-options').querySelectorAll('summary,button')].filter(el => el.checkVisibility ? el.checkVisibility() : el.offsetHeight > 0),i=buttons.indexOf(document.activeElement);if(e.key==='ArrowDown'){e.preventDefault();buttons[(i+1)%buttons.length]?.focus();}if(e.key==='ArrowUp'){e.preventDefault();buttons[(i-1+buttons.length)%buttons.length]?.focus();}if(e.key==='Escape')$('#'+prefix+'-search').focus();});
}
$('#format-options').addEventListener('click',e => {const b=e.target.closest('[data-format]');if(!b)return;state.formats.has(b.dataset.format)?state.formats.delete(b.dataset.format):state.formats.add(b.dataset.format);changed();});
for(const side of ['from','to']) {
  $('#date-'+side).addEventListener('change',changed);
  $('#clear-'+side).addEventListener('click',() => {$('#date-'+side).value='';changed();});
}
$('#clear-dates').addEventListener('click',() => {$('#date-from').value='';$('#date-to').value='';changed();});
$('#result-sort').addEventListener('change', changed);
$('#collapsed-filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-key]');
  if (!button) return;
  const {key, value} = button.dataset;
  if (key === 'from' || key === 'to') $('#date-' + key).value = '';
  else state[key].delete(value);
  refreshFacets();
  changed();
  ($('#collapsed-filters button') || $('#toggle-filters')).focus();
});
$('#clear-filters').addEventListener('click',clearAll);
$('#toggle-filters').addEventListener('click',() => {const hidden=!$('#filter-controls').hidden;$('#filter-controls').hidden=hidden;$('#toggle-filters').setAttribute('aria-expanded',String(!hidden));$('#toggle-filters').textContent=hidden?'Show filters':'Hide filters';updateCollapsedFilters();});
$('#pagination').addEventListener('click',e => {const b=e.target.closest('[data-page]');if(!b)return;state.page=Number(b.dataset.page);run();$('#results-heading').scrollIntoView({block:'start'});});
$('#connect').addEventListener('click',() => {for(const k of ['appId','apiKey','indexName'])$('#configform').elements[k].value=config[k]|| (k==='indexName'?'torah-demo-records':'');$('#settings').showModal();});
$('#close').addEventListener('click',() => $('#settings').close());
$('#configform').addEventListener('submit',e => {e.preventDefault();config=Object.fromEntries([...new FormData(e.target)].map(([k,v]) => [k,v.trim()]));try{localStorage.setItem('torah-search-config',JSON.stringify(config));}catch{}$('#settings').close();state.page=0;state.indexSize=null;run();loadOnlineFacets();});
$('#disconnect').addEventListener('click',() => {config={indexName:'torah-demo-records'};try{localStorage.removeItem('torah-search-config');}catch{}state.facets=null;state.indexSize=null;$('#settings').close();changed();});

// Apply a query passed from the homepage before the initial search runs.
const incomingQuery = new URLSearchParams(window.location.search).get('q');
if (incomingQuery !== null) $('#query').value = incomingQuery;

fetch('records.json').then(r => {if(!r.ok)throw Error('The sample records could not be loaded.');return r.json();}).then(data => {state.records=data.map(record);state.recordByID=new Map(state.records.map(r=>[r.objectID,r]));state.recordByURL=new Map(state.records.map(r=>[r.url,r]));run();loadOnlineFacets();}).catch(error => {$('#status').textContent=error.message;$('#status').classList.add('error');});
