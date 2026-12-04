// Mechanism families: a search strategy for concurrency bugs, not a list of known bugs.
// Each family says (a) where in Go source (and in a failure's output) the mechanism can occur, (b) how to search
// for it with the engine (which schedules, how to split a seed budget, where to aim, what to run concurrently),
// (c) how to explain a capture, in English and French. Plain data, read by lib/rules/scan.mjs; no network, no model.
//
// Detector entries (all regular expressions run on Go source with comments removed):
//   fn:      { name?: RegExp (function name), all: [RegExp] (all must match the body), none?: [RegExp], w, why }
//   pkg:     a named check implemented in scan.mjs (cross-function evidence), with a weight
//   symptom: [{ re, w }] matched against a failure message / oracle / trace
// status: "validated" (lifted held-out capture, see docs/rules.md), "unvalidated" (never tested on held-out bugs) or
// "dropped" (tested and did not help; kept here only so `exhumo rules list --all` can say so).

// Schedules a plan can use. args are exhumo hunt options; every one is an existing, deterministic engine schedule.
export const SCHEDULES = {
  clock1: { args: [], en: "exhumo-clock-1 (default clock, chaos jumps at clock reads)", fr: "exhumo-clock-1 (horloge par défaut, sauts de chaos aux lectures d'horloge)" },
  explore: { args: ["--clock", "explore"], en: "explore (slow CPU whose speed each seed draws: moves timers relative to the work)", fr: "explore (CPU lent dont chaque seed tire la vitesse : déplace les timers par rapport au travail)" },
  pp: { args: ["--clock", "explore", "--pp", "p=0.1,qmax=5000,jump=4"], en: "explore + precision preemption (a preemption can land on any instruction, not only at clock reads)", fr: "explore + préemption de précision (une préemption peut tomber sur n'importe quelle instruction)" },
  smp2: { args: ["--smp", "2"], en: "--smp 2 (two vCPUs: two goroutines really run at the same instant)", fr: "--smp 2 (deux vCPU : deux goroutines s'exécutent vraiment au même instant)" },
  smp4: { args: ["--smp", "cpus=4,q=200..2000"], en: "--smp cpus=4,q=200..2000 (four vCPUs, short quanta: tight data-race windows)", fr: "--smp cpus=4,q=200..2000 (quatre vCPU, quanta courts : fenêtres de data race étroites)" },
};

const CLOSE_FN = /^(Close|CloseNow|close|Stop|stop|Shutdown|shutdown|GracefulStop|Disconnect|disconnect|Release|release|Drain|drain|Unsubscribe|Terminate|Exit|Cancel|Abort|Destroy|Dispose)\w*$/;
const NIL_DEREF = /nil pointer dereference|invalid memory address/;

export const FAMILIES = [
  {
    id: "close-during-use",
    title: { en: "Close during use", fr: "Fermeture pendant l'utilisation" },
    summary: { en: "a Close/Stop/Shutdown runs while another goroutine is still inside an operation on the same object", fr: "un Close/Stop/Shutdown s'exécute pendant qu'une autre goroutine est encore dans une opération sur le même objet" },
    detect: {
      fn: [
        { name: CLOSE_FN, all: [/\b\w+\.\w+\s*=\s*nil\b/], w: 3, why: { en: "a close path sets a field to nil", fr: "un chemin de fermeture met un champ à nil" } },
        { name: CLOSE_FN, all: [/\.(Close|Stop|Shutdown|Cancel)\(\)/], w: 1, why: { en: "a close path closes inner resources", fr: "un chemin de fermeture ferme des ressources internes" } },
        { all: [/if\s+\w+(\.\w+)*\s*==\s*nil\s*\{\s*return/, /\b(conn|transport|client|stream|sess|session|pool|ctx)\w*\b/i], w: 0.5, why: { en: "an operation tolerates a nil handle (sign of a handle that can disappear)", fr: "une opération tolère un handle nil (signe qu'il peut disparaître)" } },
      ],
      pkg: [{ check: "closedFieldUsed", w: 2, why: { en: "a field reset by Close is read by other methods without the same lock", fr: "un champ remis à zéro par Close est lu par d'autres méthodes sans le même verrou" } }],
      symptom: [{ re: /use of closed|closed network connection|ErrClosed|after (Close|close|Shutdown|shutdown|Stop)|called after|already (closed|shut)/, w: 6 }, { re: NIL_DEREF, w: 2 }],
    },
    plan: [["pp", 0.4], ["explore", 0.35], ["clock1", 0.25]],
    aim: {
      en: ["start K operations (K = 2..8) and call Close while they are in flight, at an offset that varies per round (0..2 ms)", "repeat the window many times per run (rounds), each with a fresh object", "keep the operations short so many of them straddle the Close"],
      fr: ["lancez K opérations (K = 2..8) et appelez Close pendant qu'elles sont en vol, à un décalage qui change à chaque tour (0..2 ms)", "répétez la fenêtre de nombreuses fois par exécution (tours), avec un objet neuf à chaque fois", "gardez les opérations courtes pour que beaucoup chevauchent le Close"],
    },
    concurrent: { en: ["operation loop x K", "Close (once)"], fr: ["boucle d'opérations x K", "Close (une fois)"] },
    explain: {
      en: "{fn} ({where}) can run while another goroutine is still inside an operation on the same object: the close path released or reset state that the in-flight operation then used. Typical fix: mark the object closing under the lock the operations take, and release resources only after in-flight operations have finished or failed with a closed error.",
      fr: "{fn} ({where}) peut s'exécuter pendant qu'une autre goroutine est encore dans une opération sur le même objet : la fermeture a libéré ou remis à zéro un état que l'opération en cours a ensuite utilisé. Correctif type : marquer l'objet « en fermeture » sous le verrou que prennent les opérations, et ne libérer les ressources qu'après la fin (ou l'échec « fermé ») des opérations en cours.",
    },
    dev: ["quic-go#5857", "fasthttp#1205", "grpc-go#6854"],
  },
  {
    id: "double-close",
    title: { en: "Double close", fr: "Double fermeture" },
    summary: { en: "two paths (user Close, internal shutdown, reconnect, signal) both close the same channel or resource", fr: "deux chemins (Close utilisateur, arrêt interne, reconnexion, signal) ferment le même canal ou la même ressource" },
    detect: {
      fn: [
        { name: CLOSE_FN, all: [/\bclose\(\s*\w+(\.\w+)*\s*\)/], none: [/sync\.Once|\.Do\(|CompareAndSwap|Swap\(/], w: 3, why: { en: "close(ch) in a close path without a once/CAS guard", fr: "close(ch) dans un chemin de fermeture sans garde once/CAS" } },
        { all: [/if\s+!?\s*\w+(\.\w+)*\.(closed|closing|isClosed|stopped|done)\b/, /\bclose\(/], none: [/\.Lock\(\)|CompareAndSwap/], w: 2, why: { en: "a closed flag is checked without a lock or CAS, then the channel is closed", fr: "un drapeau « fermé » est testé sans verrou ni CAS, puis le canal est fermé" } },
      ],
      pkg: [{ check: "chanClosedTwice", w: 4, why: { en: "the same channel is closed in two different functions", fr: "le même canal est fermé dans deux fonctions différentes" } }],
      symptom: [{ re: /close of closed channel|close of nil channel|already closed|closed twice/, w: 10 }],
    },
    plan: [["clock1", 0.35], ["pp", 0.35], ["smp2", 0.3]],
    aim: {
      en: ["call the close path from two goroutines at once (user Close + Close, or Close + whatever closes internally: lost connection, reconnect, timeout, signal)", "make the internal path fire often: drop the peer, use short timeouts, small reconnect intervals"],
      fr: ["appelez la fermeture depuis deux goroutines à la fois (Close + Close, ou Close + ce qui ferme en interne : connexion perdue, reconnexion, timeout, signal)", "faites déclencher souvent le chemin interne : coupez le pair, timeouts courts, petits intervalles de reconnexion"],
    },
    concurrent: { en: ["Close", "Close (second caller) or the internal shutdown trigger"], fr: ["Close", "Close (second appelant) ou le déclencheur d'arrêt interne"] },
    explain: {
      en: "Two paths reach the close of the same resource ({where}): nothing makes the second one a no-op, so it closes an already-closed channel. Typical fix: guard the close with sync.Once or a CompareAndSwap on a closed flag, and let every path go through it.",
      fr: "Deux chemins atteignent la fermeture de la même ressource ({where}) : rien ne rend le second inoffensif, il ferme donc un canal déjà fermé. Correctif type : protéger la fermeture par sync.Once ou un CompareAndSwap sur un drapeau, et faire passer tous les chemins par là.",
    },
    dev: ["nsq#1326", "fasthttp#1987", "quic-go#4705", "dscale dev: concurrent CloseNow"],
  },
  {
    id: "send-on-closed",
    title: { en: "Send on closed channel", fr: "Envoi sur un canal fermé" },
    summary: { en: "a shutdown closes a channel while producers can still send on it", fr: "un arrêt ferme un canal alors que des producteurs peuvent encore y envoyer" },
    detect: {
      fn: [{ all: [/\bgo\s+func\b/, /\w+\s*<-\s*\w+/], none: [/select\s*\{/], w: 0.5, why: { en: "a goroutine sends without a select on a done channel", fr: "une goroutine envoie sans select sur un canal done" } }],
      pkg: [{ check: "chanSendAndClose", w: 5, why: { en: "a channel is closed in one function and sent on in another", fr: "un canal est fermé dans une fonction et reçoit des envois dans une autre" } }],
      symptom: [{ re: /send on closed channel/, w: 12 }],
    },
    plan: [["explore", 0.45], ["pp", 0.35], ["clock1", 0.2]],
    aim: {
      en: ["keep producers busy (traffic, deliveries, stream frames) right up to the shutdown", "shut down with the path that closes the channel (Stop, Drain, GracefulStop) while a second shutdown or drain runs", "vary how long traffic runs before the shutdown (a few ms to tens of ms) across rounds"],
      fr: ["gardez les producteurs occupés (trafic, livraisons, trames) jusqu'à l'arrêt", "arrêtez par le chemin qui ferme le canal (Stop, Drain, GracefulStop) pendant qu'un second arrêt ou drain tourne", "faites varier la durée du trafic avant l'arrêt (quelques ms à des dizaines de ms) d'un tour à l'autre"],
    },
    concurrent: { en: ["producer traffic", "shutdown (Stop/Drain/GracefulStop)", "optional: a second shutdown"], fr: ["trafic producteur", "arrêt (Stop/Drain/GracefulStop)", "option : un second arrêt"] },
    explain: {
      en: "The shutdown closes a channel ({where}) while another goroutine can still send on it: the send is not ordered after the close by any lock or done-channel. Typical fix: stop the producers (or make them select on a done channel) before closing, or never close a channel that has more than one sender.",
      fr: "L'arrêt ferme un canal ({where}) alors qu'une autre goroutine peut encore y envoyer : aucun verrou ni canal done n'ordonne l'envoi avant la fermeture. Correctif type : arrêter les producteurs (ou leur faire attendre un canal done) avant de fermer, ou ne jamais fermer un canal qui a plusieurs émetteurs.",
    },
    dev: ["grpc-go#6854", "nats.go#1882"],
  },
  {
    id: "check-then-act",
    title: { en: "Check-then-act", fr: "Vérifier-puis-agir" },
    summary: { en: "a condition is checked, the lock is released (or never taken), and the action uses state that changed in between", fr: "une condition est testée, le verrou est relâché (ou jamais pris), et l'action utilise un état qui a changé entre-temps" },
    detect: {
      fn: [
        { all: [/\.R?Unlock\(\)[\s\S]{0,600}?\.R?Lock\(\)/], w: 3, why: { en: "a lock is released and re-taken inside one function (state may change in between)", fr: "un verrou est relâché puis repris dans la même fonction (l'état peut changer entre-temps)" } },
        { all: [/atomic\.Load\w*\([\s\S]{0,300}?atomic\.Store\w*\(/], none: [/CompareAndSwap/], w: 3, why: { en: "an atomic Load then Store (not a CompareAndSwap)", fr: "un Load atomique suivi d'un Store (pas un CompareAndSwap)" } },
        { all: [/if\s+[^{\n]*\.Len\(\)\s*(==|>|!=|<)\s*\d/], w: 1, why: { en: "a length check guards a later access", fr: "un test de longueur protège un accès ultérieur" } },
      ],
      symptom: [{ re: NIL_DEREF, w: 2 }, { re: /index out of range|slice bounds out of range/, w: 3 }],
    },
    plan: [["pp", 0.5], ["clock1", 0.3], ["smp2", 0.2]],
    aim: {
      en: ["run the checking operation in a tight loop while another goroutine changes the checked state (delete, empty, replace) in a tight loop", "precision preemption is the main tool: the window between the check and the act usually has no clock read"],
      fr: ["faites tourner l'opération qui teste en boucle serrée pendant qu'une autre goroutine modifie l'état testé (supprimer, vider, remplacer) en boucle serrée", "la préemption de précision est l'outil principal : la fenêtre entre le test et l'action n'a en général aucune lecture d'horloge"],
    },
    concurrent: { en: ["reader/iterator loop", "mutator loop (delete/empty/replace)"], fr: ["boucle lecteur/itérateur", "boucle de modification (supprimer/vider/remplacer)"] },
    explain: {
      en: "{fn} ({where}) checks a condition and then acts on it, but the lock is not held across both: another goroutine changed the state in between. Typical fix: hold the lock across the check and the act, or re-check after re-acquiring it.",
      fr: "{fn} ({where}) teste une condition puis agit, mais le verrou n'est pas tenu sur les deux : une autre goroutine a modifié l'état entre-temps. Correctif type : tenir le verrou du test jusqu'à l'action, ou re-tester après l'avoir repris.",
    },
    dev: ["jellydator/ttlcache#174", "demo:py-http-oversell"],
  },
  {
    id: "lost-update",
    title: { en: "Lost update", fr: "Mise à jour perdue" },
    summary: { en: "a read-modify-write of shared state is not atomic, so concurrent updates overwrite each other", fr: "une lecture-modification-écriture d'un état partagé n'est pas atomique, des mises à jour concurrentes s'écrasent" },
    detect: {
      fn: [
        { all: [/\b\w+\.\w+(\+\+|--|\s*[+\-]=\s*)/], none: [/\.R?Lock\(\)|atomic\./], w: 1, why: { en: "a field is incremented without a lock or atomic", fr: "un champ est incrémenté sans verrou ni atomique" } },
        { all: [/(\w+)\s*:?=\s*\w+(\.\w+)*\.(Get|Load|Read)\w*\([\s\S]{0,300}?\.(Set|Store|Write|Put)\w*\(/], none: [/\.Lock\(\)|CompareAndSwap|Update\(/], w: 1, why: { en: "a value is read, changed and written back with no lock across", fr: "une valeur est lue, modifiée et réécrite sans verrou sur l'ensemble" } },
      ],
      symptom: [{ re: /negative|lost update|want \d+,? got \d+|expected \d+,? (got|but)|counter|mismatch|oversell|balance/, w: 5 }],
    },
    plan: [["smp4", 0.5], ["smp2", 0.25], ["pp", 0.25]],
    aim: {
      en: ["release two or more goroutines together (a start channel) on the same read-modify-write, many rounds per run", "check the invariant (total, counter >= 0) after every round and fail with the numbers", "use --smp: the window is a few instructions wide and needs two CPUs at once; also try --race"],
      fr: ["libérez ensemble deux goroutines ou plus (un canal de départ) sur la même lecture-modification-écriture, de nombreux tours par exécution", "vérifiez l'invariant (total, compteur >= 0) après chaque tour et échouez avec les chiffres", "utilisez --smp : la fenêtre fait quelques instructions et demande deux CPU à la fois ; essayez aussi --race"],
    },
    concurrent: { en: ["updater x N, released together"], fr: ["N goroutines de mise à jour, libérées ensemble"] },
    explain: {
      en: "Two goroutines read the same value, both change it and both write it back ({where}): one update is lost. Typical fix: do the read-modify-write under one lock, or with an atomic Add / CompareAndSwap loop.",
      fr: "Deux goroutines lisent la même valeur, la modifient et la réécrivent ({where}) : une mise à jour est perdue. Correctif type : faire la lecture-modification-écriture sous un seul verrou, ou avec un Add atomique / une boucle CompareAndSwap.",
    },
    dev: ["examples/flaky-demo", "demo:py-http-oversell", "gobench: Traditional (Data race)"],
  },
  {
    id: "map-no-lock",
    title: { en: "Map without lock", fr: "Map sans verrou" },
    summary: { en: "a shared map is written while another goroutine reads, writes or iterates it", fr: "une map partagée est écrite pendant qu'une autre goroutine la lit, l'écrit ou la parcourt" },
    detect: {
      fn: [
        { all: [/\b\w+\.\w+\[[^\]\n]+\]\s*=[^=]/], none: [/\.R?Lock\(\)|sync\.Map|\bmake\(map/], w: 1, why: { en: "a map field is written without a lock in this function", fr: "un champ map est écrit sans verrou dans cette fonction" } },
        { all: [/\bdelete\(\s*\w+\.\w+\s*,/], none: [/\.R?Lock\(\)/], w: 1, why: { en: "a map field is deleted from without a lock in this function", fr: "une entrée de map est supprimée sans verrou dans cette fonction" } },
      ],
      symptom: [{ re: /concurrent map (writes|read and map write|iteration and map write)/, w: 14 }],
    },
    plan: [["smp4", 0.6], ["smp2", 0.2], ["pp", 0.2]],
    aim: {
      en: ["call the two map-touching operations from goroutines released together, in a loop of many rounds", "the runtime's map check only fires when both accesses overlap: --smp with short quanta is the schedule that makes them overlap; --race reports it even without overlap"],
      fr: ["appelez les deux opérations qui touchent la map depuis des goroutines libérées ensemble, en boucle sur de nombreux tours", "le contrôle de map du runtime ne se déclenche que si les deux accès se chevauchent : --smp à quanta courts est le planning qui les fait se chevaucher ; --race le signale même sans chevauchement"],
    },
    concurrent: { en: ["writer (or deleter) x 2+", "reader / iterator"], fr: ["écrivain (ou suppression) x 2+", "lecteur / itération"] },
    explain: {
      en: "A map ({where}) is written while another goroutine uses it, and no lock orders the two accesses. Typical fix: protect every access with the same mutex (RWMutex for read-mostly maps) or use sync.Map.",
      fr: "Une map ({where}) est écrite pendant qu'une autre goroutine l'utilise, et aucun verrou n'ordonne les deux accès. Correctif type : protéger chaque accès par le même mutex (RWMutex si surtout des lectures) ou utiliser sync.Map.",
    },
    dev: ["sarama#2422", "gobench: Traditional (Data race)"],
  },
  {
    id: "hang-on-shutdown",
    title: { en: "Goroutine leak / hang on shutdown", fr: "Fuite de goroutine / blocage à l'arrêt" },
    summary: { en: "a goroutine blocks forever (send, receive, Wait) once its peer has gone away, so Close or the test never returns", fr: "une goroutine bloque pour toujours (envoi, réception, Wait) une fois son pair parti, et Close ou le test ne rend jamais la main" },
    detect: {
      fn: [
        { name: CLOSE_FN, all: [/\.Wait\(\)|<-\s*\w+(\.\w+)*\s*$/m], w: 2, why: { en: "a close path waits for goroutines or a channel", fr: "un chemin de fermeture attend des goroutines ou un canal" } },
        { all: [/\bgo\s+func\b[\s\S]{0,400}?\w+\s*<-\s*\w+/], none: [/select\s*\{[\s\S]{0,200}?(Done\(\)|done|quit|stop|closing|closed)/], w: 2, why: { en: "a goroutine sends on a channel with no way out if nobody receives", fr: "une goroutine envoie sur un canal sans issue si personne ne reçoit" } },
        { all: [/select\s*\{/], none: [/default:|Done\(\)|done|quit|stop|clos|time\.After|ctx/], w: 1, why: { en: "a select with no done/close case", fr: "un select sans cas done/fermeture" } },
      ],
      symptom: [{ re: /HANG|deadlock|test timed out|goroutine leak|goleak|unexpected goroutines|did not return|all goroutines are asleep/, w: 8 }],
    },
    plan: [["explore", 0.45], ["clock1", 0.3], ["pp", 0.25]],
    aim: {
      en: ["shut down while work is pending (an unread reply, a queued delivery, a blocked worker), at offsets that vary per round", "bound every Close with a watchdog that prints all goroutine stacks and fails with HANG, so a hang is a fast, matchable failure", "after Close, check runtime.NumGoroutine (or goleak) against the count before the object was created"],
      fr: ["arrêtez pendant qu'il reste du travail (réponse non lue, livraison en file, worker bloqué), à des décalages qui changent à chaque tour", "bornez chaque Close par un chien de garde qui imprime toutes les piles et échoue avec HANG : un blocage devient un échec rapide et reconnaissable", "après Close, comparez runtime.NumGoroutine (ou goleak) au nombre d'avant la création de l'objet"],
    },
    concurrent: { en: ["work producing pending results", "Close / Disconnect / Shutdown"], fr: ["travail qui produit des résultats en attente", "Close / Disconnect / Shutdown"] },
    explain: {
      en: "After the shutdown started, a goroutine ({where}) waits for something no one will do any more (a receive with no sender, a send with no receiver, a Wait whose Done never comes). Typical fix: give every blocking operation a case on a done channel closed at shutdown, or make the shutdown drain what it waits for.",
      fr: "Une fois l'arrêt commencé, une goroutine ({where}) attend quelque chose que plus personne ne fera (réception sans émetteur, envoi sans récepteur, Wait dont le Done ne vient jamais). Correctif type : donner à chaque opération bloquante un cas sur un canal done fermé à l'arrêt, ou faire vider par l'arrêt ce qu'il attend.",
    },
    dev: ["grpc-go/hang:shutdown-did-not-return", "worker-pool library issue (private study set)", "gobench: Communication Deadlock (Channel)", "etcd#22266"],
  },
  {
    id: "retry-vs-cancel",
    title: { en: "Retry vs cancel", fr: "Nouvel essai contre annulation" },
    summary: { en: "a retry/reconnect loop races with Close or a context cancel and restarts work after the object was told to stop", fr: "une boucle de nouvel essai / reconnexion entre en course avec Close ou une annulation et relance du travail après l'ordre d'arrêt" },
    detect: {
      fn: [
        { all: [/for\s*(\{|[^{\n]*\{)/, /(?:reconnect|Reconnect|retry|Retry|backoff|Backoff|redial|Redial)/, /time\.(Sleep|After|NewTimer)|\.Reset\(/], w: 3, why: { en: "a retry/reconnect loop with a sleep or timer", fr: "une boucle de nouvel essai / reconnexion avec une attente ou un timer" } },
        { name: /(?:reconnect|Reconnect|retry|Retry|redial|Redial|resume|Resume)/, all: [/./], w: 1, why: { en: "a reconnect/retry function", fr: "une fonction de reconnexion / nouvel essai" } },
      ],
      symptom: [{ re: /reconnect|retry|backoff|context canceled|connection (lost|reset)/i, w: 2 }],
    },
    plan: [["explore", 0.5], ["clock1", 0.3], ["pp", 0.2]],
    aim: {
      en: ["make the loop spin: drop the peer (close the listener / restart the server), use tiny retry and reconnect intervals", "call Close / Disconnect / cancel while a retry is sleeping or dialing; vary the offset per round", "explore is the main schedule: it moves the retry timers relative to the Close"],
      fr: ["faites tourner la boucle : coupez le pair (fermer l'écoute / redémarrer le serveur), intervalles de nouvel essai et de reconnexion minuscules", "appelez Close / Disconnect / cancel pendant qu'un nouvel essai attend ou se connecte ; faites varier le décalage à chaque tour", "explore est le planning principal : il déplace les timers de nouvel essai par rapport au Close"],
    },
    concurrent: { en: ["peer drop / restart loop", "the client's retry loop (internal)", "Close / Disconnect / cancel"], fr: ["coupure / redémarrage du pair", "la boucle de nouvel essai du client (interne)", "Close / Disconnect / annulation"] },
    explain: {
      en: "The retry loop ({where}) does not re-check that the object was closed (or the context cancelled) after it wakes up, so it restarts work, or closes again, after the shutdown. Typical fix: select on the done channel / ctx.Done() in every wait of the loop and re-check the closed state under the lock before acting.",
      fr: "La boucle de nouvel essai ({where}) ne re-vérifie pas, au réveil, que l'objet a été fermé (ou le contexte annulé) : elle relance du travail, ou referme, après l'arrêt. Correctif type : un select sur le canal done / ctx.Done() dans chaque attente de la boucle, et re-vérifier l'état fermé sous le verrou avant d'agir.",
    },
    dev: ["nsq#1326", "kubernetes#144471", "gobench: Communication Deadlock (Channel & Context)"],
  },
  {
    id: "timer-reset",
    title: { en: "Timer reset race", fr: "Course sur un timer" },
    summary: { en: "a timer callback, Reset and Stop interleave: the callback runs after Stop, twice, or on stale state", fr: "le rappel d'un timer, Reset et Stop s'entrelacent : le rappel tourne après Stop, deux fois, ou sur un état périmé" },
    detect: {
      fn: [
        { all: [/time\.AfterFunc\(/], w: 2, why: { en: "a time.AfterFunc callback", fr: "un rappel time.AfterFunc" } },
        { all: [/\b\w+(\.\w+)*\.Reset\(\s*[\w.]+\s*\)/, /time\.|[Tt]imer|[Tt]icker/], w: 2, why: { en: "a timer is Reset", fr: "un timer est réarmé (Reset)" } },
        { all: [/\.Stop\(\)/, /[Tt]imer|[Tt]icker/], none: [/if\s+!\s*\w+(\.\w+)*\.Stop\(\)/], w: 1, why: { en: "a timer is stopped without checking whether its callback already started", fr: "un timer est arrêté sans vérifier si son rappel a déjà démarré" } },
      ],
      symptom: [{ re: /timer|ticker|AfterFunc|deadline|timeout/i, w: 2 }],
    },
    plan: [["explore", 0.6], ["pp", 0.25], ["clock1", 0.15]],
    aim: {
      en: ["use durations close to the work's duration (1-5 ms) so expiry, Reset and Stop land near each other", "call Reset/Stop (or the operation that does) in a loop while the timer is about to fire", "explore draws a CPU speed per seed, which is exactly what moves expiries relative to the work"],
      fr: ["utilisez des durées proches de celle du travail (1-5 ms) pour que l'expiration, Reset et Stop tombent ensemble", "appelez Reset/Stop (ou l'opération qui le fait) en boucle pendant que le timer est sur le point d'expirer", "explore tire une vitesse de CPU par seed : c'est précisément ce qui déplace les expirations par rapport au travail"],
    },
    concurrent: { en: ["operations that Reset/Stop the timer", "the timer callback (internal)"], fr: ["opérations qui font Reset/Stop sur le timer", "le rappel du timer (interne)"] },
    explain: {
      en: "The timer's callback ({where}) can already be running when Stop or Reset is called, so it acts on state the caller believed it had cancelled. Typical fix: check Stop's result, and make the callback re-check (under the lock) that it is still the current timer, e.g. with a generation number.",
      fr: "Le rappel du timer ({where}) peut déjà tourner quand Stop ou Reset est appelé : il agit sur un état que l'appelant croyait annulé. Correctif type : tester le résultat de Stop, et faire re-vérifier par le rappel (sous verrou) qu'il est toujours le timer courant, par exemple avec un numéro de génération.",
    },
    dev: ["go-ethereum#34108", "etcd#22266"],
  },
  {
    id: "maintenance-vs-op",
    title: { en: "Snapshot / compaction vs concurrent operation", fr: "Snapshot / compaction contre opération concurrente" },
    summary: { en: "a maintenance step (snapshot, compaction, defrag, eviction, expiry, rebalance, reboot) runs while a regular operation is in progress", fr: "une maintenance (snapshot, compaction, défragmentation, éviction, expiration, rééquilibrage, redémarrage) tourne pendant une opération ordinaire" },
    detect: {
      fn: [
        { name: /^(Snapshot|snapshot|Compact|compact|Defrag|defrag|Restore|restore|Rotate|Flush|Purge|purge|Evict|evict|Expire|expire|Rebalance|Resize|resize|Reload|Reboot|Tune|Recover|Rebuild|Cleanup|cleanup|Prune|prune|Vacuum|Truncate|Reset)\w*$/, all: [/./], w: 1.5, why: { en: "a maintenance operation", fr: "une opération de maintenance" } },
        { all: [/\bgo\s+\w+(\.\w+)*\.(purge|evict|expire|cleanup|compact|snapshot|janitor|gc)\w*\(/i], w: 2, why: { en: "maintenance runs in its own goroutine", fr: "la maintenance tourne dans sa propre goroutine" } },
      ],
      symptom: [{ re: /snapshot|compact|defrag|evict|expir|revision|page|index|reboot|restore/i, w: 3 }],
    },
    plan: [["explore", 0.4], ["pp", 0.35], ["clock1", 0.25]],
    aim: {
      en: ["make the maintenance step frequent: small thresholds (snapshot count, cache size, TTL, expiry interval) so it runs many times per run", "weight the operation mix toward the maintenance step while regular reads/writes run (a fixed 70% maintenance mix caught a defrag-vs-snapshot crash that a uniform mix missed)", "run the maintenance and the operation from different goroutines on the same object"],
      fr: ["rendez la maintenance fréquente : petits seuils (nombre de snapshots, taille du cache, TTL, intervalle d'expiration) pour qu'elle tourne souvent", "orientez le mélange d'opérations vers la maintenance pendant les lectures/écritures ordinaires (un mélange fixe à 70 % de maintenance a capturé un crash défragmentation-contre-snapshot qu'un mélange uniforme manquait)", "lancez la maintenance et l'opération depuis des goroutines différentes sur le même objet"],
    },
    concurrent: { en: ["regular reads/writes", "the maintenance step (explicit call or a low threshold)"], fr: ["lectures/écritures ordinaires", "la maintenance (appel explicite ou seuil bas)"] },
    explain: {
      en: "The maintenance step {fn} ({where}) replaces or frees state that a concurrent operation still uses: the two are not ordered by the same lock or reference count. Typical fix: let the maintenance swap state only when no operation holds the old one (lock, reference count or epoch), or make operations re-read the state after it.",
      fr: "La maintenance {fn} ({where}) remplace ou libère un état qu'une opération concurrente utilise encore : les deux ne sont pas ordonnées par le même verrou ou compteur de références. Correctif type : ne laisser la maintenance échanger l'état que quand aucune opération ne tient l'ancien (verrou, compteur, époque), ou faire relire l'état aux opérations après elle.",
    },
    dev: ["etcd#20271", "etcd#22266", "worker-pool library issue (private study set, 2)"],
  },
  {
    id: "callback-under-lock",
    title: { en: "Callback under lock", fr: "Rappel sous verrou" },
    summary: { en: "a user callback is called with an internal lock held (deadlock when it calls back in) or with the lock released mid-iteration", fr: "un rappel utilisateur est appelé verrou interne tenu (blocage s'il rappelle l'objet) ou verrou relâché au milieu d'une itération" },
    detect: {
      fn: [
        { strip: /defer\s+[\w.]+\.R?Unlock\(\)/g, all: [/\.Lock\(\)(?:(?!Unlock\(\))[\s\S]){0,600}?\b\w+\.(on[A-Z]\w*|On[A-Z]\w*|cb|callback|hook|handler|fn|evict\w*)\(/], w: 4, why: { en: "a callback field is called while a lock is held", fr: "un champ de rappel est appelé pendant qu'un verrou est tenu" } },
        { all: [/\.R?Unlock\(\)\s*(\/\/[^\n]*)?\n\s*\w+\(/, /for\s/], w: 2, why: { en: "a loop unlocks to call a function, then continues with its iterator", fr: "une boucle déverrouille pour appeler une fonction, puis continue avec son itérateur" } },
      ],
      symptom: [{ re: /all goroutines are asleep|deadlock|HANG/, w: 4 }],
    },
    plan: [["clock1", 0.4], ["pp", 0.4], ["explore", 0.2]],
    aim: {
      en: ["register a callback that calls back into the object (Len, Get, Delete) and trigger it", "if the lock is released during iteration: run deletes from another goroutine while iterating", "a reentrant deadlock usually shows on the first seed; if it does not, the callback is not reached: fix the harness, not the schedule"],
      fr: ["enregistrez un rappel qui rappelle l'objet (Len, Get, Delete) et déclenchez-le", "si le verrou est relâché pendant l'itération : lancez des suppressions depuis une autre goroutine pendant l'itération", "un blocage réentrant se voit en général dès la première seed ; sinon, le rappel n'est pas atteint : corrigez le harnais, pas le planning"],
    },
    concurrent: { en: ["iteration / eviction that calls the callback", "a callback that re-enters, or a concurrent mutator"], fr: ["itération / éviction qui appelle le rappel", "un rappel qui ré-entre, ou une modification concurrente"] },
    explain: {
      en: "{fn} ({where}) calls user code while holding its lock (or after releasing it mid-iteration): a callback that re-enters deadlocks, and a concurrent change invalidates the iterator. Typical fix: collect what the callbacks need under the lock, release it, then call them.",
      fr: "{fn} ({where}) appelle du code utilisateur en tenant son verrou (ou après l'avoir relâché au milieu d'une itération) : un rappel qui ré-entre bloque, et une modification concurrente invalide l'itérateur. Correctif type : rassembler sous verrou ce dont les rappels ont besoin, relâcher, puis les appeler.",
    },
    dev: ["hashicorp/golang-lru#230", "jellydator/ttlcache#174"],
  },
  {
    id: "waitgroup-misuse",
    title: { en: "WaitGroup misuse", fr: "Mauvais usage de WaitGroup" },
    summary: { en: "WaitGroup.Add races with Wait (Add inside the goroutine, or Add after Close began waiting)", fr: "WaitGroup.Add entre en course avec Wait (Add dans la goroutine, ou après que Close a commencé à attendre)" },
    detect: {
      fn: [
        { all: [/\bgo\s+func\([^)]*\)\s*\{[^}]{0,200}?\.Add\(1\)/], w: 4, why: { en: "WaitGroup.Add is called inside the goroutine it counts", fr: "WaitGroup.Add est appelé dans la goroutine qu'il compte" } },
      ],
      pkg: [{ check: "wgAddAndWaitInClose", w: 3, why: { en: "the same WaitGroup is Waited in a close path and Added elsewhere", fr: "le même WaitGroup est attendu dans un chemin de fermeture et incrémenté ailleurs" } }],
      symptom: [{ re: /WaitGroup is reused|negative WaitGroup counter|WaitGroup misuse/, w: 14 }],
    },
    plan: [["smp2", 0.4], ["pp", 0.4], ["clock1", 0.2]],
    aim: {
      en: ["start new work (the path that calls Add) while Close/Wait runs, from two goroutines released together", "call Close twice concurrently if Close itself Adds or Waits"],
      fr: ["lancez du nouveau travail (le chemin qui appelle Add) pendant que Close/Wait tourne, depuis deux goroutines libérées ensemble", "appelez Close deux fois en parallèle si Close lui-même fait Add ou Wait"],
    },
    concurrent: { en: ["new work (Add)", "Close / Wait"], fr: ["nouveau travail (Add)", "Close / Wait"] },
    explain: {
      en: "WaitGroup.Add ({where}) can run concurrently with Wait, which the WaitGroup contract forbids once the counter may be zero: Wait returns early or panics. Typical fix: call Add before starting the goroutine and refuse new work (under a lock) once Close has started.",
      fr: "WaitGroup.Add ({where}) peut s'exécuter en même temps que Wait, ce que le contrat de WaitGroup interdit quand le compteur peut être nul : Wait rend la main trop tôt ou panique. Correctif type : appeler Add avant de lancer la goroutine, et refuser tout nouveau travail (sous verrou) une fois Close commencé.",
    },
    dev: ["dscale dev: WaitGroup reused in Close", "gobench: Go-Specific (WaitGroup)"],
  },
  {
    id: "use-after-release",
    title: { en: "Use after release (pooled object)", fr: "Utilisation après libération (objet recyclé)" },
    summary: { en: "an object is returned to a pool (or its handler returns) while a goroutine still holds and uses it", fr: "un objet est rendu à un pool (ou son handler rend la main) alors qu'une goroutine le tient et l'utilise encore" },
    detect: {
      fn: [
        { all: [/sync\.Pool/], w: 1, why: { en: "objects are recycled through a sync.Pool", fr: "des objets sont recyclés par un sync.Pool" } },
        { all: [/\.(Put|Release\w*|release\w*|reset)\(/, /\.(Reset|reset)\(\)|\*\w+\s*=\s*\w+\{\}/], w: 2, why: { en: "an object is reset and put back for reuse", fr: "un objet est remis à zéro et rendu pour réutilisation" } },
      ],
      symptom: [{ re: /after (the )?[Hh]andler|handler (finished|returned)|already released|use after (free|release|put)/, w: 7 }, { re: NIL_DEREF, w: 1 }],
    },
    plan: [["clock1", 0.35], ["explore", 0.35], ["pp", 0.3]],
    aim: {
      en: ["start a goroutine from the handler that keeps using the request context/object after the handler returns", "send many short requests so the pool recycles the object quickly", "vary how long the goroutine waits before touching the object (0..2 ms)"],
      fr: ["lancez depuis le handler une goroutine qui continue d'utiliser le contexte/l'objet après le retour du handler", "envoyez beaucoup de requêtes courtes pour que le pool recycle vite l'objet", "faites varier l'attente de la goroutine avant de toucher l'objet (0..2 ms)"],
    },
    concurrent: { en: ["short requests (recycling)", "a goroutine that outlives its handler"], fr: ["requêtes courtes (recyclage)", "une goroutine qui survit à son handler"] },
    explain: {
      en: "The object ({where}) was released for reuse while another goroutine still held it, so that goroutine saw a reset or recycled object. Typical fix: copy what the goroutine needs before the handler returns, or take a reference that delays the release.",
      fr: "L'objet ({where}) a été rendu pour réutilisation alors qu'une autre goroutine le tenait encore : elle a vu un objet remis à zéro ou recyclé. Correctif type : copier ce dont la goroutine a besoin avant le retour du handler, ou prendre une référence qui retarde la libération.",
    },
    dev: ["fasthttp#1205", "fasthttp#2090"],
  },
  {
    id: "lock-order",
    title: { en: "Lock order (AB-BA)", fr: "Ordre des verrous (AB-BA)" },
    summary: { en: "two paths take the same two locks in opposite orders", fr: "deux chemins prennent les deux mêmes verrous dans des ordres opposés" },
    detect: {
      fn: [],
      pkg: [{ check: "lockOrderInversion", w: 6, why: { en: "two functions take the same two locks in opposite orders", fr: "deux fonctions prennent les deux mêmes verrous dans des ordres opposés" } }],
      symptom: [{ re: /all goroutines are asleep|deadlock|HANG|test timed out/, w: 3 }],
    },
    plan: [["pp", 0.5], ["smp2", 0.3], ["explore", 0.2]],
    aim: {
      en: ["run the two paths concurrently in a loop, released together", "a deadlock is silent: add a watchdog that dumps stacks and fails with HANG"],
      fr: ["faites tourner les deux chemins en parallèle en boucle, libérés ensemble", "un interblocage est silencieux : ajoutez un chien de garde qui imprime les piles et échoue avec HANG"],
    },
    concurrent: { en: ["path taking A then B", "path taking B then A"], fr: ["chemin qui prend A puis B", "chemin qui prend B puis A"] },
    explain: {
      en: "Two paths ({where}) take the same two locks in opposite orders; when each holds its first lock, both wait forever. Typical fix: one global lock order, or release the first lock before taking the second.",
      fr: "Deux chemins ({where}) prennent les deux mêmes verrous dans des ordres opposés ; quand chacun tient son premier verrou, les deux attendent pour toujours. Correctif type : un ordre global des verrous, ou relâcher le premier avant de prendre le second.",
    },
    dev: ["gobench: Resource Deadlock (AB-BA deadlock)"],
  },
];

// Validation status per family, from the held-out evaluation (docs/rules.md). Families not listed are unvalidated.
export const STATUS = {};

export const familyStatus = (id) => STATUS[id]?.status || "unvalidated";
export const byId = (id) => FAMILIES.find((f) => f.id === id);
