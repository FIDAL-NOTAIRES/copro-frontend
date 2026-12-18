// COPRO — POST /api/analyse
// Lot 1 : QUALIFICATION par lecture d'image des pièces SANS couche de texte
// (règlements anciens scannés, procès-verbaux photocopiés). Les pièces à
// couche de texte sont qualifiées dans le navigateur, sans appel ici.
//
// Même garde-fou que la passe 2 de FUSION :
//   - rien ne part sans validation explicite d'un compte autorisé ;
//   - l'autorisation est vérifiée ICI, côté serveur : le navigateur envoie son
//     jeton Google (celui de la connexion Drive), on demande à Google le
//     courriel qu'il porte, et on le compare à COPRO_AUTORISES.
//
// Variables d'environnement du projet Vercel `copro` :
//   ANTHROPIC_API_KEY   obligatoire — clé API Anthropic
//   COPRO_AUTORISES     obligatoire — courriels autorisés, séparés par des virgules
//   COPRO_MODELE        facultatif  — modèle appelé (défaut : claude-sonnet-5)
//   COPRO_COUT_PAGE_EUR facultatif  — coût estimé par page affiché avant envoi (défaut : 0.03)
//
// Deux actions :
//   { action:"estimer", jeton }                          → { autorise, courriel, modele, coutPageEur, configure, motif }
//   { action:"qualifier", jeton, nom, pages:[{numero, image}] }
//                                                        → { type, date, dateAssemblee, assembleesCitees, confiance }
//   { action:"analyser", jeton, nature, texte?, pages?, contexte }  (lot 2)
//        nature = "reglement" : extraits des zones ciblées + extraits des lots → synthèse par zone, fiche par lot
//        nature = "pv"        : texte (ou images) d'un procès-verbal → résolutions, travaux, procédures, dettes
//        nature = "financier" : appel de fonds, état daté, impayés, budget, fiche synthétique → montants et échéances
//   L'extraction des zones du règlement (par article, à défaut par expression) se fait dans le
//   navigateur : seuls les extraits utiles partent ici, jamais le règlement entier.

import { neon } from '@neondatabase/serverless';

const MODELE_DEFAUT = 'claude-sonnet-5';
const COUT_PAGE_DEFAUT = 0.03;
const PAGES_MAX = 3;
const PAGES_MAX_ANALYSE = 6;
const SIGNES_MAX = 120000;
const API = 'https://api.anthropic.com/v1/messages';
const TYPES = ['RCP', 'RCPM', 'PVAG', 'AF', 'EDA', 'IMP', 'CE', 'DTG', 'DPC', 'BUD', 'FSC', 'CTR', 'EHF', 'AQ'];

function autorises() {
  return String(process.env.COPRO_AUTORISES || '')
    .split(/[,;\s]+/).map((c) => c.trim().toLowerCase()).filter(Boolean);
}

async function courrielDuJeton(jeton) {
  if (!jeton) return null;
  const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + jeton } });
  if (!r.ok) return null;
  const j = await r.json();
  return j && j.user && j.user.emailAddress ? String(j.user.emailAddress).toLowerCase() : null;
}

function reglages() {
  return {
    modele: process.env.COPRO_MODELE || MODELE_DEFAUT,
    coutPageEur: Number(process.env.COPRO_COUT_PAGE_EUR) > 0 ? Number(process.env.COPRO_COUT_PAGE_EUR) : COUT_PAGE_DEFAUT,
    // coût estimé par million de jetons, affiché avant envoi (entrée / sortie)
    coutEntreeMJ: Number(process.env.COPRO_COUT_ENTREE_MJ) > 0 ? Number(process.env.COPRO_COUT_ENTREE_MJ) : 3,
    coutSortieMJ: Number(process.env.COPRO_COUT_SORTIE_MJ) > 0 ? Number(process.env.COPRO_COUT_SORTIE_MJ) : 15
  };
}

const CONSIGNE = `Tu qualifies des pièces de copropriété françaises à partir de l'image de leurs premières pages. Tu rends UNIQUEMENT un objet JSON, sans texte autour, sans balises de code.

Types possibles (un seul) :
- "RCP"  : règlement de copropriété et/ou état descriptif de division (acte d'origine)
- "RCPM" : acte modificatif du règlement de copropriété ou de l'état descriptif de division
- "PVAG" : procès-verbal d'assemblée générale des copropriétaires
- "AF"   : appel de fonds ou appel de charges
- "EDA"  : état daté ou pré-état daté
- "IMP"  : mise en demeure, relance ou procédure pour charges impayées
- "CE"   : carnet d'entretien de l'immeuble
- "DTG"  : diagnostic technique global
- "DPC"  : diagnostic des parties communes (amiante, plomb, termites...)
- "BUD"  : budget prévisionnel ou comptes approuvés du syndicat
- "FSC"  : fiche synthétique de la copropriété
- "CTR"  : contrat liant le syndicat (ascenseur, chauffage, gardiennage, entretien...)
- "EHF"  : état hypothécaire (relevé des formalités du service de la publicité foncière)
- "AQ"   : impossible à qualifier

Structure attendue :
{
  "type": "PVAG",
  "date": "JJ/MM/AAAA",              // date propre de la pièce (acte, appel, diagnostic...) ; null si illisible
  "dateAssemblee": "JJ/MM/AAAA",     // pour un procès-verbal seulement : date de l'assemblée tenue ; sinon null
  "assembleesCitees": ["JJ/MM/AAAA"],// pour un procès-verbal : dates d'AUTRES assemblées citées dans le texte visible ; sinon []
  "confiance": "haute" | "moyenne" | "faible"
}

Règles : ne devine jamais une date ; null plutôt qu'une date fausse. Un humain valide ensuite chaque qualification à l'écran.`;

function nettoyerJSON(texte) {
  let t = String(texte || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

const DATE_RE = /^\d{2}\/\d{2}\/\d{4}$/;
function date(v) { return typeof v === 'string' && DATE_RE.test(v.trim()) ? v.trim() : null; }

async function qualifier(res, corps, courriel) {
  const { modele } = reglages();
  const cle = process.env.ANTHROPIC_API_KEY;
  if (!cle) return res.status(500).json({ erreur: 'ANTHROPIC_API_KEY absente du projet Vercel' });
  const pages = Array.isArray(corps.pages) ? corps.pages.filter((p) => p && Number.isInteger(p.numero) && typeof p.image === 'string' && p.image.length > 100) : [];
  if (!pages.length) return res.status(400).json({ erreur: 'pages vide' });
  if (pages.length > PAGES_MAX) return res.status(413).json({ erreur: `trop de pages (${pages.length} > ${PAGES_MAX})` });

  const contenu = [{ type: 'text', text: `Pièce déposée : ${corps.nom || 'sans nom'}. Voici ses ${pages.length} première(s) page(s).` }];
  for (const p of pages) {
    contenu.push({ type: 'text', text: `Page ${p.numero}` });
    contenu.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: p.image.replace(/^data:[^,]+,/, '') } });
  }
  const r = await fetchIA(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': cle, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: modele, max_tokens: 1000, system: CONSIGNE, messages: [{ role: 'user', content: contenu }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return res.status(502).json({ erreur: 'Anthropic — ' + ((j && j.error && j.error.message) || `HTTP ${r.status}`) });
  const texte = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  let brut;
  try { brut = nettoyerJSON(texte); }
  catch (e) { return res.status(502).json({ erreur: 'réponse non structurée du modèle', extrait: texte.slice(0, 300) }); }
  return res.status(200).json({
    type: TYPES.includes(brut.type) ? brut.type : 'AQ',
    date: date(brut.date),
    dateAssemblee: date(brut.dateAssemblee),
    assembleesCitees: (Array.isArray(brut.assembleesCitees) ? brut.assembleesCitees : []).map(date).filter(Boolean),
    confiance: ['haute', 'moyenne', 'faible'].includes(brut.confiance) ? brut.confiance : 'faible',
    modele, courriel,
    usage: j.usage ? { entree: j.usage.input_tokens, sortie: j.usage.output_tokens } : null
  });
}


const COMMUN = `Tu travailles pour un office notarial français, sur des pièces de copropriété (loi du 10 juillet 1965, décret du 17 mars 1967). Tu rends UNIQUEMENT un objet JSON, sans texte autour, sans balises de code. Règles : n'invente rien ; null plutôt qu'une valeur douteuse ; dates au format JJ/MM/AAAA ; montants en euros, en chiffres, point décimal, sans espace ni symbole. Rédaction en français soutenu, sobre, au présent, sans formule de politesse.

SOURCES (règle de l'office, 11/12/2026) : pour chaque information relevée, indique d'où elle vient, dans un champ "source" placé à côté d'elle : {"piece": "nom de la pièce si le texte en réunit plusieurs (titre entre ===== ), sinon null", "page": numéro de la page (repère [[page N]] qui précède le passage dans le texte, ou numéro de l'image), "extrait": "citation EXACTE du passage, recopiée mot pour mot, 30 mots au plus, sans reformulation"}. Si tu ne peux pas citer mot pour mot, "extrait": null. Jamais d'extrait inventé ou reformulé.`;

const CONSIGNES = {
  reglement: COMMUN + `

Tu reçois des EXTRAITS d'un règlement de copropriété (et de ses modificatifs), regroupés par ZONE ciblée ; chaque zone indique comment l'extrait a été repéré (par article ou par expression). Tu peux aussi recevoir des extraits de l'état descriptif de division relatifs à certains lots.

Structure attendue :
{
  "zones": [
    {"id": "z1", "synthese": "texte rédigé de deux à cinq phrases résumant ce que prévoit le règlement sur cette zone", "references": "article 5, article 7", "vigilance": "aucune" | "attention" | "alerte", "motif": "pourquoi, si attention ou alerte ; sinon null"}
  ],
  "lots": [
    {"numero": "12", "consistance": "texte tel que décrit à l'état descriptif", "annexes": "cave n° 3, emplacement de stationnement n° 8…" , "tantiemes": "125/10000", "tantiemesParticuliers": "ascenseur : 40/1000…",
     "sources": {"consistance": {"piece": null, "page": 4, "extrait": "..."}, "tantiemes": {"piece": null, "page": 4, "extrait": "..."}}}
  ],
  "organisations": {"syndicatSecondaire": true | false | null, "unionOuAsl": "texte ou null"}
}

Une entrée "zones" par zone reçue, avec le même identifiant. Si l'extrait ne traite finalement pas du sujet, synthese = null. "vigilance" : "alerte" pour une clause qui restreint fortement l'usage ou la cession du lot (clause d'agrément, interdiction d'activité, droits réservés au promoteur encore en vigueur…), "attention" pour une clause à signaler au client, "aucune" sinon. Une entrée "lots" par lot dont un extrait est fourni ; champs null si l'extrait ne le dit pas.`,

  pv: COMMUN + `

Tu reçois un procès-verbal d'assemblée générale des copropriétaires.

Structure attendue :
{
  "dateAssemblee": "JJ/MM/AAAA",
  "nature": "ordinaire" | "extraordinaire" | null,
  "sources": {"dateAssemblee": {"page": 1, "extrait": "..."}, "syndic": {"page": 2, "extrait": "..."}, "budget": {...}, "impayes": {...}},
  "syndic": "nom du syndic en exercice à l'issue de l'assemblée, ou null",
  "resolutions": [
    {"numero": "3", "objet": "résumé en une phrase", "decision": "adoptée" | "rejetée" | "ajournée" | "sans vote",
     "majorite": "article 24" | "article 25" | "article 25-1" | "article 26" | "unanimité" | null,
     "travaux": null | {"objet": "...", "montant": 123456.00, "financement": "appels de fonds" | "fonds de travaux" | "emprunt collectif" | "non précisé",
                         "echeances": [{"date": "JJ/MM/AAAA", "montant": 0.00, "pourcentage": 25}]},
     "lots": ["12"], "source": {"page": 3, "extrait": "..."}}
  ],
  "procedures": [{"objet": "...", "etat": "en cours" | "envisagée" | "terminée"}],
  "empruntCollectif": null | {"montant": 0.00, "objet": "..."},
  "impayes": null | {"montant": 0.00, "date": "JJ/MM/AAAA"},
  "budget": null | {"montant": 0.00, "exercice": "2026"},
  "autorisationsLots": [{"lot": "12", "objet": "travaux autorisés sur ce lot (résumé)"}],
  "pointsAttention": ["phrase courte"]
}

"resolutions" : toutes les résolutions, dans l'ordre. "lots" d'une résolution : les lots expressément visés, sinon []. "procedures" : tout litige, procédure judiciaire, expertise ou recouvrement contentieux mentionné, avec son état à la date de l'assemblée.`,

  edd: COMMUN + `

Tu reçois l'ÉTAT DESCRIPTIF DE DIVISION d'une copropriété (tableau ou liste des lots) et, le cas échéant, les MODIFICATIFS qui l'ont changé. But : contrôler que les tantièmes des lots tombent juste sur le total du règlement. Donne l'état APRÈS application des modificatifs reçus, dans l'ordre chronologique.

Structure attendue :
{
  "lots": [{"numero": "12", "generaux": 125, "speciaux": {"ascenseur": 40, "bâtiment A": 210}}],
  "totaux": {"generaux": 10000, "speciaux": {"ascenseur": 1000, "bâtiment A": 5000}},
  "sources": {"totaux": {"piece": "...", "page": 12, "extrait": "..."}, "tableau": {"piece": "...", "page": 10, "extrait": "..."}},
  "actes": [{"piece": "nom de la pièce", "nature": "origine" | "modificatif", "date": "JJ/MM/AAAA" | null, "lotsModifies": ["12", "13"]}],
  "complet": true | false,
  "remarques": "phrase courte ou null"
}

"lots" : TOUS les lots de l'état descriptif, sans en omettre, avec leurs tantièmes de charges générales (quote-part des parties communes générales) en nombre, et leurs tantièmes de charges spéciales par clé (bâtiment, escalier, ascenseur, chauffage…) ; {} si aucune. "totaux" : les totaux ANNONCÉS par le règlement (ex. 10 000 / 10 000), PAS une somme que tu calcules ; null si le règlement n'en annonce pas. "complet" : false si le texte reçu est coupé ou si des lots manquent visiblement (numérotation interrompue). Ne calcule aucune somme : le contrôle est fait ensuite par le code.`,

  financier: COMMUN + `

Tu reçois une pièce financière de copropriété : appel de fonds, état daté ou pré-état daté, mise en demeure ou relance pour impayés, budget prévisionnel ou comptes approuvés, ou fiche synthétique.

Structure attendue :
{
  "datePiece": "JJ/MM/AAAA",
  "syndic": "nom ou null",
  "sources": {"syndic": {"page": 1, "extrait": "..."}, "budgetAnnuel": {...}, "impayesCoproprietaires": {...}, "fondsTravaux": {...}},
  "budgetAnnuel": null | {"montant": 0.00, "exercice": "2026"},
  "impayesCoproprietaires": null | {"montant": 0.00, "date": "JJ/MM/AAAA"},
  "detteSyndicat": {"empruntCollectif": null | 0.00, "decouvert": null | 0.00, "fournisseursEchus": null | 0.00},
  "fondsTravaux": null | 0.00,
  "procedures": [{"objet": "...", "etat": "en cours" | "envisagée" | "terminée"}],
  "appels": [{"lot": "12" | null, "objet": "provision sur charges, travaux de ravalement…", "montant": 0.00, "exigibilite": "JJ/MM/AAAA", "travaux": true | false}],
  "quotePartLot": [{"lot": "12", "chargesAnnuelles": 0.00, "tantiemes": "125/10000 ou null (tantièmes du lot tels que la pièce les indique)", "source": {"page": 1, "extrait": "..."}}],
  "impayesLot": [{"lot": "12", "montant": 0.00, "source": {"page": 1, "extrait": "..."}}],
  "designationLots": [{"lot": "12", "designation": "description du lot telle que la pièce la donne (consistance, annexes), ou null", "source": {"page": 1, "extrait": "..."}}]
}

"impayesCoproprietaires" : le total des impayés de l'ensemble des copropriétaires envers le syndicat (fiche synthétique, annexes comptables, état daté), pas ceux d'un seul lot. "detteSyndicat" : ce que le syndicat doit lui-même (emprunt collectif restant dû, découvert bancaire, dettes fournisseurs échues). "appels" : chaque appel ou échéance avec sa date d'exigibilité, avec sa "source". "designationLots" : seulement si la pièce décrit le lot (état daté, appel de fonds détaillé).`
};

async function analyser(res, corps, courriel) {
  const { modele } = reglages();
  const cle = process.env.ANTHROPIC_API_KEY;
  if (!cle) return res.status(500).json({ erreur: 'ANTHROPIC_API_KEY absente du projet Vercel' });
  const consigne = CONSIGNES[corps.nature];
  if (!consigne) return res.status(400).json({ erreur: 'nature inconnue', natures: Object.keys(CONSIGNES) });
  const texte = typeof corps.texte === 'string' ? corps.texte.slice(0, SIGNES_MAX) : '';
  const pages = Array.isArray(corps.pages) ? corps.pages.filter((p) => p && Number.isInteger(p.numero) && typeof p.image === 'string' && p.image.length > 100) : [];
  if (!texte && !pages.length) return res.status(400).json({ erreur: 'ni texte ni pages' });
  if (pages.length > PAGES_MAX_ANALYSE) return res.status(413).json({ erreur: `trop de pages (${pages.length} > ${PAGES_MAX_ANALYSE})` });
  const ctx = corps.contexte || {};
  const contenu = [{ type: 'text', text: `Pièce : ${ctx.nom || 'sans nom'}.` + (Array.isArray(ctx.lots) && ctx.lots.length ? ` Lots analysés pour le client : ${ctx.lots.join(', ')}.` : '') }];
  if (texte) contenu.push({ type: 'text', text: texte });
  for (const p of pages) {
    contenu.push({ type: 'text', text: `Page ${p.numero}` });
    contenu.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: p.image.replace(/^data:[^,]+,/, '') } });
  }
  const r = await fetchIA(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': cle, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: modele, max_tokens: corps.nature === 'edd' ? 16000 : 8000, system: consigne, messages: [{ role: 'user', content: contenu }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return res.status(502).json({ erreur: 'Anthropic — ' + ((j && j.error && j.error.message) || `HTTP ${r.status}`) });
  const sortie = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  let resultat;
  try { resultat = nettoyerJSON(sortie); }
  catch (e) { return res.status(502).json({ erreur: 'réponse non structurée du modèle', extrait: sortie.slice(0, 300) }); }
  return res.status(200).json({ resultat, modele, courriel, usage: j.usage ? { entree: j.usage.input_tokens, sortie: j.usage.output_tokens } : null });
}

// ---- synthèse d'équipe du jeudi (10/12/2026) ----
// L'état de chaque dossier COPRO vit dans le Drive du client ; pour que la tâche du jeudi
// puisse lire les dossiers, la page dépose à chaque enregistrement un court résumé
// (POST action « resume ») dans la table copro_synthese de la base (DATABASE_URL).
// Lecture : GET /api/analyse?synthese=1&associe=<initiales ou nom>&cle=<COPRO_CLE_SYNTHESE>,
// même forme de réponse que MARTEAU, VITIS et FUSION.
// Variables : DATABASE_URL (base Neon), COPRO_CLE_SYNTHESE (24 caractères au moins),
// COPRO_DOMAINES facultatif (domaines de courriel admis à déposer un résumé, défaut fidal.notaires.fr,fidal.com),
// COPRO_URL facultatif (adresse publique de COPRO pour les liens).
const sansAccent = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9@. ]+/g, ' ').replace(/\s+/g, ' ').trim();
const plur = (n, un, plusieurs) => n + ' ' + (n > 1 ? plusieurs : un);
const texte = (v, max) => String(v == null ? '' : v).slice(0, max || 200);
function db() {
  if (!process.env.DATABASE_URL) { const e = new Error('DATABASE_URL absente sur le projet copro'); e.code503 = true; throw e; }
  return neon(process.env.DATABASE_URL);
}
async function table(sql) {
  await sql`CREATE TABLE IF NOT EXISTS copro_synthese (
    dossier TEXT PRIMARY KEY, maj TIMESTAMPTZ NOT NULL DEFAULT now(), par TEXT, resume JSONB NOT NULL)`;
}
function domainesAdmis() {
  return String(process.env.COPRO_DOMAINES || 'fidal.notaires.fr,fidal.com').split(/[,;\s]+/).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
}
function personne(p) {
  const o = p && typeof p === 'object' ? p : {};
  const courriel = /@/.test(String(o.courriel || '')) ? texte(o.courriel, 120).trim().toLowerCase() : '';
  return { nom: texte(o.nom, 80).trim(), courriel };
}
// résumé nettoyé : seuls les champs attendus, bornés ; aucun montant n'est accepté
function resumePropre(r) {
  const o = r && typeof r === 'object' ? r : {};
  const ent = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
  return {
    le: texte(o.le, 30), nom: texte(o.nom, 160), kivia: texte(o.kivia, 40).trim(),
    notaire: personne(o.notaire),
    collaborateurs: (Array.isArray(o.collaborateurs) ? o.collaborateurs : []).slice(0, 2).map(personne).filter((c) => c.nom || c.courriel),
    analyse: Boolean(o.analyse), pc: o.pc == null ? null : Math.min(100, ent(o.pc)), grave: ent(o.grave), divergences: ent(o.divergences),
    pieces: ent(o.pieces), lots: ent(o.lots), accord: ['demande', 'accorde', 'refuse'].includes(o.accord) ? o.accord : null,
    voyant: ['vert', 'orange', 'rouge'].includes(o.voyant) ? o.voyant : null,
    points: (Array.isArray(o.points) ? o.points : []).slice(0, 12).map((x) => texte(x, 200)).filter(Boolean),
  };
}
async function deposerResume(res, corps, courriel, autorise) {
  const domaine = courriel ? courriel.split('@')[1] : '';
  if (!courriel) return res.status(401).json({ erreur: 'jeton Google absent ou expiré' });
  if (!autorise && !domainesAdmis().includes(domaine)) return res.status(403).json({ erreur: 'compte non admis à déposer un résumé', courriel });
  const dossier = texte(corps.dossier, 80).trim();
  if (!/^[\w-]{10,}$/.test(dossier)) return res.status(400).json({ erreur: 'identifiant de dossier Drive requis' });
  const r = resumePropre(corps.resume);
  if (!r.kivia) return res.status(400).json({ erreur: 'numéro Kivia requis' });
  const sql = db(); await table(sql);
  await sql`INSERT INTO copro_synthese (dossier, maj, par, resume) VALUES (${dossier}, now(), ${courriel}, ${JSON.stringify(r)}::jsonb)
    ON CONFLICT (dossier) DO UPDATE SET maj = now(), par = EXCLUDED.par, resume = EXCLUDED.resume`;
  return res.status(200).json({ ok: true });
}
function initialesDe(p) {
  const res = new Set();
  const loc = String(p.courriel || '').split('@')[0];
  if (loc) res.add(sansAccent(loc.split(/[.\-_ ]+/).filter(Boolean).map((m) => m[0]).join('')).replace(/ /g, ''));
  const mots = sansAccent(p.nom).split(/[ .\-]+/).filter(Boolean);
  if (mots.length > 1) {
    res.add(mots.map((m) => m[0]).join(''));
    // « DUMETZ Jean-François » → nom de famille en tête : on essaie aussi la rotation
    for (let i = 1; i < mots.length; i++) res.add(mots.slice(i).concat(mots.slice(0, i)).map((m) => m[0]).join(''));
  }
  const nomBrut = String(p.nom || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
  const parTirets = nomBrut.split(/[ .]+/).filter(Boolean).map((m) => m.split('-').map((x) => x[0]).join(''));
  if (parTirets.length > 1) { res.add(parTirets.join('')); res.add(parTirets.slice(1).concat(parTirets[0]).join('')); }
  return res;
}
async function synthese(req, res, q) {
  const attendu = String(process.env.COPRO_CLE_SYNTHESE || '');
  if (attendu.length < 24) return res.status(503).json({ erreur: 'synthèse fermée : COPRO_CLE_SYNTHESE absente sur le projet (24 caractères au moins)' });
  if (String(q.cle || '') !== attendu) return res.status(403).json({ erreur: 'clé de synthèse refusée' });
  const associe = String(q.associe || '').trim();
  if (!associe) return res.status(400).json({ erreur: 'associe requis (initiales ou nom)' });
  const a = sansAccent(associe), aCompact = a.replace(/ /g, '');
  const estAssocie = (p) => p && (p.nom || p.courriel) && (sansAccent(p.nom) === a || sansAccent(p.nom).split(' ').includes(a) || sansAccent(p.courriel) === a || initialesDe(p).has(aCompact));
  const sql = db(); await table(sql);
  const lignes = await sql`SELECT dossier, maj, resume FROM copro_synthese ORDER BY resume->>'nom'`;
  const hote = req.headers['x-forwarded-host'] || req.headers.host || '';
  const base = String(process.env.COPRO_URL || (hote ? 'https://' + hote : '')).replace(/\/+$/, '');
  const parCollab = new Map(); let pAssocie = null, n = 0;
  for (const d of lignes) {
    const s = d.resume && typeof d.resume === 'object' ? d.resume : {};
    if (!estAssocie(s.notaire)) continue;
    n++; pAssocie = pAssocie || s.notaire;
    // 11/12/2026 (voie allégée retenue par JFD) : le résumé est celui de la dernière ouverture ; sa date est dite dès qu'il a
    // plus d'un jour, pour qu'aucun chiffre ancien ne passe pour frais (COPRO garde ses pièces au Drive du client : le
    // serveur ne peut rien recalculer seul)
    const age = Date.now() - new Date(d.maj).getTime();
    const au = age > 86400000 ? ' (au ' + String(new Date(d.maj).getUTCDate()).padStart(2, '0') + '/' + String(new Date(d.maj).getUTCMonth() + 1).padStart(2, '0') + ')' : '';
    const m = [];
    if (s.analyse && s.pc != null) m.push('justificatifs à ' + s.pc + ' %' + au); else m.push('analyse non commencée');
    if (s.grave) m.push(plur(s.grave, 'divergence grave', 'divergences graves') + au);
    if (s.pieces) m.push(plur(s.pieces, 'pièce à obtenir', 'pièces à obtenir') + au);
    if (s.accord === 'demande') m.push('accord du notaire en attente');
    const ligne = m.join(', ') + (s.kivia ? ' — Kivia ' + s.kivia : '');
    const points = [...(Array.isArray(s.points) ? s.points : []), ...(s.pieces ? [plur(s.pieces, 'pièce à obtenir', 'pièces à obtenir')] : [])];
    const collabs = Array.isArray(s.collaborateurs) ? s.collaborateurs.filter((c) => c && (c.nom || c.courriel)) : [];
    (collabs.length ? collabs : [null]).forEach((c, rang) => {
      const cle = c ? (c.courriel || sansAccent(c.nom)) : '—';
      if (!parCollab.has(cle)) parCollab.set(cle, { nom: c ? (c.nom || c.courriel) : 'Sans collaborateur désigné', courriel: c && c.courriel ? c.courriel : null, dossiers: [] });
      parCollab.get(cle).dossiers.push(Object.assign({ reference: s.kivia || '', denomination: s.nom || '', ligne: ligne + (rang ? ' — en deuxième collaborateur' : ''),
        points, lien: base + '/?dossier=' + encodeURIComponent(d.dossier) }, rang ? { role: 'deuxième collaborateur' } : {}));
    });
  }
  const collaborateurs = [...parCollab.values()].sort((x, y) => (x.nom === 'Sans collaborateur désigné') - (y.nom === 'Sans collaborateur désigné') || x.nom.localeCompare(y.nom, 'fr'));
  return res.status(200).json({
    outil: 'COPRO', genere_le: new Date().toISOString(),
    associe: { cle: associe, nom: pAssocie ? pAssocie.nom || associe : associe, courriel: pAssocie && pAssocie.courriel ? pAssocie.courriel : null },
    destinataires: [...new Set(collaborateurs.map((c) => c.courriel).filter(Boolean))],
    sans_courriel: collaborateurs.filter((c) => !c.courriel).map((c) => c.nom),
    dossiers: n, collaborateurs,
  });
}

// ---- appel depuis FUSION (12/12/2026, lot 2 « FUSION fait lire les PV par COPRO ») ----
// FUSION appelle cette fonction depuis le navigateur, avec le même jeton Google : on ouvre
// la porte à son adresse (et à ses adresses de prévisualisation), rien d'autre. Le contrôle
// du compte (COPRO_AUTORISES) reste le même. COPRO_ORIGINES facultatif : autres adresses admises.
const ORIGINES_DEFAUT = ['https://fusion-three-kappa.vercel.app'];
function origineAdmise(o) {
  if (!o) return false;
  const liste = ORIGINES_DEFAUT.concat(String(process.env.COPRO_ORIGINES || '').split(/[,;\s]+/).map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean));
  return liste.includes(o) || /^https:\/\/fusion-[a-z0-9-]+-jean-francoisdumetz-7391s-projects\.vercel\.app$/.test(o);
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const origine = req.headers && req.headers.origin;
  if (origineAdmise(origine)) {
    res.setHeader('Access-Control-Allow-Origin', origine);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(origineAdmise(origine) ? 204 : 403).end();
  try {
    // synthèse du jeudi : lue par la tâche planifiée avec sa clé
    if (req.method === 'GET' && String((req.query || {}).synthese || '') === '1') return await synthese(req, res, req.query);
    if (req.method !== 'POST') return res.status(405).json({ erreur: 'POST attendu' });
    const corps = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const liste = autorises();
    const courriel = await courrielDuJeton(corps.jeton);
    const autorise = Boolean(courriel) && liste.includes(courriel);
    const { modele, coutPageEur, coutEntreeMJ, coutSortieMJ } = reglages();

    if (corps.action === 'estimer') {
      return res.status(200).json({
        autorise, courriel, modele, coutPageEur, coutEntreeMJ, coutSortieMJ, pagesMax: PAGES_MAX, pagesMaxAnalyse: PAGES_MAX_ANALYSE, signesMax: SIGNES_MAX,
        configure: Boolean(process.env.ANTHROPIC_API_KEY) && liste.length > 0,
        motif: !process.env.ANTHROPIC_API_KEY ? 'clé API absente' : !liste.length ? 'aucun compte autorisé (COPRO_AUTORISES vide)' : !courriel ? 'jeton Google absent ou expiré' : !autorise ? 'compte non autorisé' : null
      });
    }
    if (corps.action === 'qualifier') {
      if (!autorise) return res.status(403).json({ erreur: 'Lecture d\'image réservée aux comptes autorisés', courriel: courriel || null });
      return await qualifier(res, corps, courriel);
    }
    if (corps.action === 'analyser') {
      if (!autorise) return res.status(403).json({ erreur: 'Analyse réservée aux comptes autorisés', courriel: courriel || null });
      return await analyser(res, corps, courriel);
    }
    if (corps.action === 'resume') return await deposerResume(res, corps, courriel, autorise);
    return res.status(400).json({ erreur: 'action inconnue', actions: ['estimer', 'qualifier', 'analyser', 'resume'] });
  } catch (e) {
    return res.status(e && e.code503 ? 503 : 500).json({ erreur: e.message || String(e) });
  }
}


/* PLAFOND MENSUEL DES APPELS PAYANTS (18/12/2026, JFD) — tenu par MORNING (/api/plafond) : 10 $ puis paliers de 5 $.
   Palier atteint et non validé par Jean-François Dumetz : l'appel à l'IA n'est pas fait, une réponse « refusée » (429)
   portant le motif est rendue à la place, et l'outil l'affiche comme toute erreur du service. Lecture gardée 60 s ;
   si MORNING ne répond pas, l'appel se fait normalement (une panne du relevé ne bloque pas l'étude). */
let _plafondLu = null;
async function fetchIA(url, options) {
  if (!_plafondLu || Date.now() - _plafondLu.le > 60000) {
    let bloque = false;
    try { const r = await fetch("https://connexion-omega.vercel.app/api/plafond", { signal: AbortSignal.timeout(5000) }); if (r.ok) bloque = !!(await r.json()).en_attente; } catch (e) { /* MORNING muet : on continue */ }
    _plafondLu = { le: Date.now(), bloque };
  }
  if (_plafondLu.bloque) {
    const message = "Plafond mensuel des appels payants atteint : en attente de validation par Jean-François Dumetz dans MORNING.";
    return new Response(JSON.stringify({ type: "error", error: { type: "plafond", message } }), { status: 429, headers: { "Content-Type": "application/json" } });
  }
  return fetch(url, options);
}
