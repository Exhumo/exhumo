// Plain-language text (English + French) for Crash Atlas search results and the static family pages.
// Isomorphic (bundled into the search page). Everything here is written from the atlas record of each family
// (title, note, fix reference, replay evidence): no claim that the record does not support.

export const LANGS = ["en", "fr"];

// What each crash type means, for someone who is not a Go expert.
export const CLASS_TEXT = {
  "send-closed": { en: "The program sent a message on a channel that another part of the program had already closed. It usually happens during shutdown, when two goroutines disagree about who stops first.", fr: "Le programme a envoyé un message sur un canal qu'une autre partie du programme avait déjà fermé. Cela arrive souvent à l'arrêt, quand deux tâches ne sont pas d'accord sur qui s'arrête en premier." },
  "close-closed": { en: "The program closed the same channel twice. Two code paths both believed they were the one to shut something down.", fr: "Le programme a fermé deux fois le même canal. Deux chemins du code pensaient chacun être celui qui arrête le service." },
  "close-nil": { en: "The program closed a channel that was never created.", fr: "Le programme a fermé un canal qui n'avait jamais été créé." },
  "nil-deref": { en: "The program used something that was empty (a nil pointer). Often an object is used after it was reset or before it was ready.", fr: "Le programme a utilisé une valeur vide (un pointeur nil). Souvent un objet est utilisé après avoir été remis à zéro, ou avant d'être prêt." },
  "index-range": { en: "The program read past the end of a list.", fr: "Le programme a lu au-delà de la fin d'une liste." },
  "slice-range": { en: "The program cut a piece of memory with bounds that do not fit.", fr: "Le programme a découpé un morceau de mémoire avec des bornes qui ne tiennent pas." },
  "map-write": { en: "Two goroutines wrote to the same map at the same time without a lock. Go stops the program on purpose when it sees this.", fr: "Deux tâches ont écrit dans la même table (map) en même temps, sans verrou. Go arrête volontairement le programme quand il le détecte." },
  "map-rw": { en: "One goroutine read a map while another wrote to it, without a lock.", fr: "Une tâche lisait une table (map) pendant qu'une autre écrivait dedans, sans verrou." },
  "map-iter": { en: "One goroutine walked through a map while another changed it, without a lock.", fr: "Une tâche parcourait une table (map) pendant qu'une autre la modifiait, sans verrou." },
  deadlock: { en: "Every goroutine is waiting for another one: nothing can move, so Go stops the program.", fr: "Toutes les tâches attendent une autre tâche : plus rien n'avance, alors Go arrête le programme." },
  "wg-negative": { en: "A WaitGroup was told that more work finished than had started.", fr: "Un WaitGroup a reçu plus de « terminé » que de « commencé »." },
  unlock: { en: "A lock was released that was not held.", fr: "Un verrou a été libéré alors qu'il n'était pas pris." },
  timeout: { en: "A test or a call took longer than its time limit: something waited for an event that came late or never.", fr: "Un test ou un appel a dépassé son délai : quelque chose attendait un événement arrivé trop tard, ou jamais." },
  leak: { en: "Goroutines were still running after the test ended: they are stuck waiting and never finish (a goroutine leak).", fr: "Des tâches tournaient encore après la fin du test : elles sont bloquées et ne se terminent jamais (fuite de goroutines)." },
  race: { en: "Two goroutines touched the same memory at the same time and at least one wrote to it (a data race). The result depends on timing.", fr: "Deux tâches ont touché la même mémoire en même temps, et au moins une écrivait (une « data race »). Le résultat dépend du hasard du minutage." },
  "dup-metrics": { en: "The same metric was registered twice, so the metrics library refused it and the program stopped at startup.", fr: "La même métrique a été enregistrée deux fois : la bibliothèque de métriques l'a refusée et le programme s'est arrêté au démarrage." },
  oom: { en: "The program ran out of memory.", fr: "Le programme a manqué de mémoire." },
  "stack-overflow": { en: "A function called itself without end until the stack was full.", fr: "Une fonction s'est appelée elle-même sans fin jusqu'à remplir la pile." },
  custom: { en: "The program stopped on its own check: a condition it relies on was false.", fr: "Le programme s'est arrêté sur sa propre vérification : une condition dont il dépend était fausse." },
};

// Short causes in plain words, per family (real bugs from public issues). Others use the class text + the title.
export const FAMILY_TEXT = {
  "grpc-go#6854": { en: "During GracefulStop, the gRPC server closes its internal worker channel while a connection is still handing it a new request. The request is sent on the closed channel and the whole server crashes. Introduced in v1.60.0 by a change to how Stop waits for resources.", fr: "Pendant GracefulStop, le serveur gRPC ferme son canal interne de travailleurs alors qu'une connexion lui confie encore une requête. La requête part sur le canal fermé et tout le serveur plante. Introduit en v1.60.0 par un changement de la façon dont Stop attend ses ressources." },
  "grpc-go#6854/sibling:stopServerWorkers-close-closed": { en: "The same two goroutines as grpc-go #6854, in the other order: the worker channel is closed twice during Stop/GracefulStop. The same fix removes both.", fr: "Les deux mêmes tâches que grpc-go #6854, dans l'autre ordre : le canal des travailleurs est fermé deux fois pendant Stop/GracefulStop. Le même correctif supprime les deux." },
  "quic-go#4705": { en: "When the HTTP/3 server shuts down, two code paths both decrease the connection counter and both close the same channel.", fr: "À l'arrêt du serveur HTTP/3, deux chemins du code décrémentent le compteur de connexions et ferment tous les deux le même canal." },
  "nats.go#1882": { en: "At shutdown, with a Drain running at the same time, the client sends a status event on a subscription channel that was already closed.", fr: "À l'arrêt, avec un Drain en cours en même temps, le client envoie un événement d'état sur le canal d'un abonnement déjà fermé." },
  "fasthttp#1205": { en: "A request context is reset and reused while something still asks it whether it is done; the internal server pointer is already empty.", fr: "Un contexte de requête est remis à zéro et réutilisé pendant que quelque chose lui demande encore s'il est terminé ; le pointeur interne vers le serveur est déjà vide." },
  "fasthttp#1987": { en: "During Server.Shutdown, the same per-IP connection is closed twice; the second close uses an already emptied pointer.", fr: "Pendant Server.Shutdown, la même connexion (compteur par IP) est fermée deux fois ; la seconde fermeture utilise un pointeur déjà vidé." },
  "fasthttp#2090": { en: "When the HTTP proxy answers with an error, a deferred close runs on a connection that was never set. Not a timing bug: it happens every time the proxy refuses.", fr: "Quand le proxy HTTP renvoie une erreur, une fermeture différée s'exécute sur une connexion jamais affectée. Ce n'est pas un problème de minutage : cela arrive à chaque refus du proxy." },
  "sarama#2422": { en: "Several consumer groups share the single package-level sticky balance strategy. When they rebalance at the same time, they write to the same map and Go stops the program. The fix gives each group its own strategy (NewBalanceStrategySticky).", fr: "Plusieurs groupes de consommateurs partagent la même stratégie d'équilibrage « sticky » globale. S'ils se rééquilibrent en même temps, ils écrivent dans la même table et Go arrête le programme. Le correctif donne à chaque groupe sa propre stratégie (NewBalanceStrategySticky)." },
  "caddy#7079": { en: "After a configuration change fails and is rolled back, the admin server is swapped, and the /metrics handler then uses an object that is empty.", fr: "Après l'échec puis l'annulation d'un changement de configuration, le serveur d'administration est remplacé et la page /metrics utilise ensuite un objet vide." },
  "caddy#6813": { en: "A second reverse_proxy (inside handle or subroute) registers the upstream-health metric again, so Caddy stops at startup.", fr: "Un second reverse_proxy (dans handle ou subroute) enregistre une deuxième fois la métrique de santé des serveurs amont : Caddy s'arrête au démarrage." },
  "quic-go#5857": { en: "If a connection is closed right after the handshake, the packet packer cuts a buffer with wrong bounds while building the close packet.", fr: "Si une connexion est fermée juste après la poignée de main, l'empaqueteur découpe un tampon avec de mauvaises bornes en construisant le paquet de fermeture." },
  "nsq#1326": { en: "On SIGTERM, nsqd's Exit() runs twice (once from the service wrapper, once from the signal handler) and closes the same channel twice.", fr: "À la réception de SIGTERM, Exit() de nsqd s'exécute deux fois (par le gestionnaire de service et par celui des signaux) et ferme deux fois le même canal." },
  "mochi-mqtt-server#290": { en: "A QoS 1/2 publish refused by the ACL check gets no acknowledgement and no disconnect, so the client waits forever.", fr: "Une publication QoS 1/2 refusée par le contrôle d'accès ne reçoit ni accusé de réception ni déconnexion : le client attend indéfiniment." },
  "go-ethereum#34108": { en: "Flaky test: the table's background revalidation pings a node that was inserted while a FINDNODE request was being handled, leaving one unexpected packet.", fr: "Test instable : la revalidation en arrière-plan de la table « ping » un nœud ajouté pendant le traitement d'une requête FINDNODE, ce qui laisse un paquet inattendu." },
  "go-ethereum#33630": { en: "Flaky test: code-change hooks are emitted in map iteration order, which changes from run to run. Not a data race; the fix makes the order deterministic.", fr: "Test instable : les « hooks » de changement de code sont émis dans l'ordre de parcours d'une table, qui change à chaque exécution. Ce n'est pas une data race ; le correctif rend l'ordre déterministe." },
  "etcd#22266": { en: "Flaky test: the watch loop has a fixed 10-second budget, which is exceeded when the watch goroutines are delayed. Timing only.", fr: "Test instable : la boucle de surveillance a un budget fixe de 10 secondes, dépassé quand les tâches de surveillance sont retardées. Purement une question de minutage." },
  "redis-py#2624": { en: "In the async client, a command cancelled at the wrong moment leaves the connection out of step: every later reply belongs to the previous command (CVE-2023-28859).", fr: "Dans le client asynchrone, une commande annulée au mauvais moment désynchronise la connexion : chaque réponse suivante appartient à la commande précédente (CVE-2023-28859)." },
  "node-tar#448": { en: "A hard-link entry is written before the file it points to, so extraction fails with 'Cannot hard link'.", fr: "Une entrée de lien physique est écrite avant le fichier qu'elle désigne : l'extraction échoue avec « Cannot hard link »." },
  "commons-pool#POOL-424": { en: "invalidateObject() can leave threads waiting for an object until their timeout, then they fail with NoSuchElementException.", fr: "invalidateObject() peut laisser des threads attendre un objet jusqu'à leur délai, puis échouer avec NoSuchElementException." },
  "langgraph#9270": { en: "Two checkpoint writes wait for each other in the background pool (order inversion), so invoke hangs.", fr: "Deux écritures de point de reprise s'attendent mutuellement dans le pool d'arrière-plan (inversion d'ordre) : invoke reste bloqué." },
  "langgraph#8579": { en: "A single resume value is accepted while two interrupts are pending in one subgraph task; one interrupt stays pending.", fr: "Une seule valeur de reprise est acceptée alors que deux interruptions attendent dans une même tâche de sous-graphe ; l'une reste en attente." },
  "langgraph#9106": { en: "Resuming one of two parallel interrupts in a subgraph runs a finished sibling node again (its side effect happens twice).", fr: "Reprendre l'une de deux interruptions parallèles dans un sous-graphe relance un nœud voisin déjà terminé (son effet se produit deux fois)." },
  "langgraph#8608": { en: "The error handler runs but the original exception is still raised when the failing node shares a step with a parallel sibling.", fr: "Le gestionnaire d'erreur s'exécute, mais l'exception d'origine est quand même levée quand le nœud en échec partage une étape avec un voisin parallèle." },
  "langgraph#9276": { en: "Resuming a compiled subgraph runs again a node that had already completed in the interrupted or failed step.", fr: "Reprendre un sous-graphe compilé relance un nœud déjà terminé dans l'étape interrompue ou en échec." },
  "langgraph#8382": { en: "When a thread is continued, DeltaChannel replays parallel writes in a different order than they ran, so the state is wrong.", fr: "Quand un fil est repris, DeltaChannel rejoue les écritures parallèles dans un autre ordre que celui d'origine : l'état devient faux." },
};

export const UI = {
  en: {
    known: "Known bug family", related: "Looks related, not confirmed", new: "New: not in the public atlas",
    knownLead: "This crash matches a bug that Exhumo has already reproduced.",
    relatedLead: "Some parts match a known family, but not enough to say it is the same bug.",
    newLead: "No public family matches. That is an honest answer, not a failure: here is how to capture it.",
    cause: "What happens", affected: "Affected versions", fix: "Fix", reproduce: "Reproduce it", issue: "Public issue", why: "Why this match",
    confidence: "Confidence", proof: "Evidence", reproduced: "Reproduced by Exhumo", fixProven: "fix proven", fixProvenN: (n, f) => `fix proven: ${n - f}/${n} seeds pass on the fixed build`, fixChecked: "fix checked by Exhumo on the fixed build", fixedUpstream: "fixed upstream (fix not re-run by Exhumo)",
    deterministic: "deterministic replay (same seed, same hash)", capture: "Capture it", yourVersion: "Your version",
    firstBad: "first bad", lastBad: "last bad seen", firstFixed: "fixed in", unknown: "not pinned",
    privacy: "Runs in your browser. Nothing you paste is sent anywhere.",
  },
  fr: {
    known: "Famille de bug connue", related: "Ressemble, sans certitude", new: "Nouveau : absent de l'atlas public",
    knownLead: "Ce plantage correspond à un bug qu'Exhumo a déjà reproduit.",
    relatedLead: "Certains éléments ressemblent à une famille connue, mais pas assez pour dire que c'est le même bug.",
    newLead: "Aucune famille publique ne correspond. C'est une réponse honnête, pas un échec : voici comment le capturer.",
    cause: "Ce qui se passe", affected: "Versions touchées", fix: "Correctif", reproduce: "Le reproduire", issue: "Ticket public", why: "Pourquoi ce résultat",
    confidence: "Confiance", proof: "Preuves", reproduced: "Reproduit par Exhumo", fixProven: "correctif prouvé", fixProvenN: (n, f) => `correctif prouvé : ${n - f}/${n} graines passent sur la version corrigée`, fixChecked: "correctif vérifié par Exhumo sur la version corrigée", fixedUpstream: "corrigé en amont (correctif non rejoué par Exhumo)",
    deterministic: "rejeu déterministe (même graine, même empreinte)", capture: "Le capturer", yourVersion: "Votre version",
    firstBad: "première version touchée", lastBad: "dernière version touchée vue", firstFixed: "corrigé en", unknown: "non déterminé",
    privacy: "Tout se passe dans votre navigateur. Rien de ce que vous collez n'est envoyé.",
  },
};

/** plain cause of a family in a language: curated text, else the crash-type explanation */
export function causeOf(f, lang = "en", cls = null) {
  const c = FAMILY_TEXT[f.id]?.[lang];
  if (c) return c;
  const k = cls || f.sigs?.map((s) => s.m).find(Boolean);
  const ct = CLASS_TEXT[classKey(k)]?.[lang];
  return ct || (lang === "fr" ? "Voir le titre de la famille et la preuve de reproduction." : "See the family title and the reproduction evidence.");
}
// local copy of crashClass's patterns (kept small: the text module must not import the engine)
function classKey(m) {
  const s = String(m || "");
  const t = [["send-closed", /send on closed/], ["close-closed", /close of closed/], ["close-nil", /close of nil/], ["nil-deref", /nil pointer|invalid memory/], ["index-range", /index out of range/], ["slice-range", /slice bounds/], ["map-write", /concurrent map writes/], ["map-rw", /concurrent map read/], ["map-iter", /concurrent map iteration/], ["deadlock", /asleep/], ["timeout", /timed out|time out|timeout/], ["leak", /goleak|unexpected goroutines/], ["race", /data race|^race$/], ["dup-metrics", /duplicate metrics/]];
  for (const [k, re] of t) if (re.test(s)) return k;
  return s ? "custom" : "";
}

/** evidence badges: what Exhumo itself proved for this family (the part a text search cannot copy) */
export function proofOf(f, lang = "en") {
  const u = UI[lang]; const r = f.repro || {}; const out = [];
  if (r.replay?.hash) out.push({ k: "reproduced", text: `${u.reproduced}: seed ${r.replay.seed} → ${r.replay.hash}` });
  else if (r.crashState) out.push({ k: "reproduced", text: `${u.reproduced}: crash state ${r.crashState.state}` });
  else if (["fixed", "reproduced"].includes(f.st)) out.push({ k: "reproduced", text: u.reproduced });
  if (r.fixCheck?.seeds) out.push({ k: "fix", text: u.fixProvenN(r.fixCheck.seeds, r.fixCheck.failed || 0) });
  else if (r.fixCheck?.checked) out.push({ k: "fix", text: u.fixChecked });
  else if (f.st === "fixed") out.push({ k: "upstream", text: u.fixedUpstream });
  if (r.replay?.hash) out.push({ k: "det", text: u.deterministic });
  return out;
}
