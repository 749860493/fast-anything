import type { ProbeMode } from '../types.js';

export function clojureHelper(mode: ProbeMode) {
  return String.raw`
(def ^:private faCallsV4Busy (atom false))
(defn- faCallsV4Fail [] (throw (java.lang.IllegalArgumentException.)))
(defn- faCallsV4Append [s]
  (let [f (java.io.File. (java.lang.System/getenv "FAST_ANYTHING_OUTPUT"))]
    (when (> (+ (.length f) (count s) 1) ${mode === 'record' ? 8388608 : 33554432}) (faCallsV4Fail))
    (spit f (str s "\n") :encoding "UTF-8" :append true)))
(defn- faCallsV4Number [n input]
  (when-not (integer? n) (faCallsV4Fail))
  (cond (<= -9007199254740991 n 9007199254740991) (str n)
        input (faCallsV4Fail)
        :else (str "\"" n "\"")))
(defn- faCallsV4Array [items encode limit]
  (when (> (count items) 300000) (faCallsV4Fail))
  (let [out (java.lang.StringBuilder. "[")]
    (doseq [x items]
      (when (> (.length out) 1) (.append out ","))
      (.append out ^String (encode x))
      (when (>= (.length out) limit) (faCallsV4Fail)))
    (.toString (.append out "]"))))
(defn- faCallsV4Json [x input]
  (cond (integer? x) (faCallsV4Number x input)
        (boolean? x) (str x)
        (and (nil? x) (not input)) "null"
        (or (vector? x) (list? x)) (faCallsV4Array x #(faCallsV4Number % input) (if input 2097152 8388608))
        :else (faCallsV4Fail)))
(defn- faCallsV4Typed [kinds args replay]
  (mapv (fn [kind x]
          (case kind
            :list (cond (and replay (vector? x)) (into '() (rseq x))
                        (and (not replay) (list? x)) x
                        :else (faCallsV4Fail))
            :ints (if (vector? x) x (faCallsV4Fail))
            :int (if (integer? x) x (faCallsV4Fail))
            :bool (if (boolean? x) x (faCallsV4Fail))
            :json (if (list? x) (faCallsV4Fail) x)))
        kinds args))
(defn- faCallsV4ArgsJson [args]
  (faCallsV4Array args #(faCallsV4Json % true) 2097152))
${mode === 'record' ? writer : reader}`;
}

const writer = String.raw`
(def ^:private faCallsV4Records (atom 0))
(def ^:private faCallsV4Attempts (atom 0))
(defn- faCallsV4Claim []
  (and (< @faCallsV4Records 16) (< @faCallsV4Attempts 64)
       (compare-and-set! faCallsV4Busy false true) (swap! faCallsV4Attempts inc)))
(defn- faCallsV4Capture [args kinds]
  (try (faCallsV4ArgsJson (faCallsV4Typed kinds args false)) (catch java.lang.Exception _ nil)))
(defn- faCallsV4Save [before value ns]
  (when (and before (< @faCallsV4Records 16))
    (try
      (faCallsV4Append (str "{\"args\":" before ",\"after\":" before
          ",\"value\":" (faCallsV4Json value false) ",\"ns\":" ns "}"))
      (swap! faCallsV4Records inc)
      (catch java.lang.Exception _ nil))))`;

// A compact JSON subset. The Clojure reader is intentionally never invoked
// on replay data. A failed token must not skip past an unexpected byte.
const reader = String.raw`
(defn- faCallsV4Read [^String line arity]
  (when (> (.length line) 2097152) (faCallsV4Fail))
  (let [m (re-matcher #"\G(?:\[|\]|,|true|false|-?(?:0|[1-9][0-9]*))" line)
        token #(if (.find m) (.group m) (faCallsV4Fail))
        number (fn [s] (let [n (java.lang.Long/parseLong s)]
                           (when-not (<= -9007199254740991 n 9007199254740991) (faCallsV4Fail))
                           n))
        array (fn [read-one limit]
                (loop [a [] t (token)]
                  (if (and (empty? a) (= t "]")) a
                    (do
                      (when (>= (count a) limit) (faCallsV4Fail))
                      (let [updated (conj a (read-one t)) delimiter (token)]
                        (case delimiter
                          "]" updated
                          "," (recur updated (token))
                          (faCallsV4Fail)))))))
        value (fn [t] (case t
                        "true" true
                        "false" false
                        "[" (array number 300000)
                        (number t)))]
    (when-not (= (token) "[") (faCallsV4Fail))
    (let [args (array value arity)]
      (when-not (and (= arity (count args)) (= (.end m) (.length line))) (faCallsV4Fail))
      args)))`;
