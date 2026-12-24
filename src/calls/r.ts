// Conservative R adapter. Only braced, top-level `name <- function(...)`
// definitions that do not inspect their caller are offered. The probe replaces
// the function, right after its definition, with a wrapper that has the same
// formals. It uses base R only and parses replay data without evaluating it.
import type { Adapter, Binding } from './types.js';

type Token = { kind: 'word' | 'value' | 'op'; text: string; start: number; line: number };
type Definition = { binding: Binding; end: number };

const RAW = /[rR](["'])(-*)([([{])/y;
const SCAN =
  /(\n)|([ \t\r\f\v\uFEFF]+|#[^\n]*)|("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`|0[xX][\da-fA-F]+[Li]?|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[Li]?)|([\p{L}.][\p{L}\p{M}\p{N}._]*)|(<<-|->>|:::|::|:=|<-|->|\|>|==|!=|<=|>=|&&|\|\||%[^%\n]*%|[-+*/^<>!&|~?:=$@\\_(){}[\],;])/uy;

// A Map, because R identifiers such as `constructor` are not brackets.
const PAIRS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);
const RESERVED = new Set(
  'if else repeat while function for next break in TRUE FALSE NULL Inf NaN NA ...'.split(' '),
);
// A wrapper adds frames and forces arguments, so anything that observes the
// caller, the call or argument presence is rejected, as are outer assignments.
const UNSAFE = new Set(
  [
    'substitute missing nargs match.call sys.call sys.calls sys.function sys.frame',
    'sys.frames sys.nframe sys.parent sys.parents sys.status parent.frame parent.env',
    'environment eval.parent assign UseMethod NextMethod standardGeneric browser',
  ]
    .join(' ')
    .split(' '),
);

/** Returns undefined for anything it cannot tokenize, so callers fail closed. */
function lex(text: string): Token[] | undefined {
  const tokens: Token[] = [];
  let at = 0;
  let line = 1;
  while (at < text.length) {
    RAW.lastIndex = SCAN.lastIndex = at;
    const raw = RAW.exec(text);
    let part: string;
    let kind: Token['kind'] | undefined;
    if (raw) {
      const close = raw[3] === '(' ? ')' : raw[3] === '[' ? ']' : '}';
      const terminator = close + raw[2] + raw[1];
      const stop = text.indexOf(terminator, RAW.lastIndex);
      if (stop < 0) return undefined;
      part = text.slice(at, stop + terminator.length);
      kind = 'value';
    } else {
      const match = SCAN.exec(text);
      if (!match) return undefined;
      part = match[0]!;
      if (match[3] !== undefined) kind = 'value';
      else if (match[4] !== undefined) kind = 'word';
      else if (match[2] === undefined) kind = 'op';
    }
    if (kind) tokens.push({ kind, text: part, start: at, line });
    line += part.split('\n').length - 1;
    at += part.length;
  }
  return tokens;
}

const usable = (name: string) => !RESERVED.has(name) && !name.startsWith('.fa') && !/^\.\.\d+$/.test(name);

function definitions(text: string, file: string): Definition[] {
  const tokens = /\.r$/i.test(file) ? lex(text) : undefined;
  if (!tokens) return [];

  const partner = new Map<number, number>();
  const depth: number[] = [];
  const open: number[] = [];
  for (const [i, token] of tokens.entries()) {
    const opening = PAIRS.get(token.text);
    if (opening) {
      const start = open.pop();
      if (start === undefined || tokens[start]!.text !== opening) return [];
      partner.set(start, i);
      partner.set(i, start);
    }
    depth[i] = open.length;
    if (token.text === '(' || token.text === '[' || token.text === '{') open.push(i);
  }
  if (open.length) return [];

  const is = (i: number, ...texts: string[]) => texts.includes(tokens[i]?.text ?? '');
  // Next (or previous) token index, ignoring newlines.
  const step = (i: number, by = 1) => {
    do i += by;
    while (is(i, '\n'));
    return i;
  };
  // Rejects `x <-\n f <- ...` and bodies of brace-less if/for/while/else.
  const startsStatement = (i: number) => {
    if (i > 0 && !is(i - 1, '\n', ';')) return false;
    const at = step(i, -1);
    const previous = tokens[at];
    if (!previous || is(at, ';', ']', '}')) return true;
    if (previous.text === ')')
      return !is(step(partner.get(at)!, -1), 'if', 'for', 'while', 'function', '\\');
    return previous.kind !== 'op' && !is(at, 'else', 'repeat');
  };

  const seen = new Map<string, number>();
  const found: Definition[] = [];
  for (const [i, name] of tokens.entries()) {
    if (depth[i] !== 0 || name.kind !== 'word' || !is(i + 1, '<-', '=')) continue;
    const keyword = step(i + 1);
    const paren = step(keyword);
    const close = partner.get(paren);
    if (!is(keyword, 'function', '\\') || !is(paren, '(') || close === undefined) continue;
    if (!startsStatement(i)) continue;
    seen.set(name.text, (seen.get(name.text) ?? 0) + 1);

    const head: string[] = [];
    const groups: Token[][] = [[]];
    for (let j = paren + 1; j < close; j++) {
      if (is(j, '\n')) continue;
      head.push(tokens[j]!.text);
      if (is(j, ',') && depth[j] === 1) groups.push([]);
      else groups.at(-1)!.push(tokens[j]!);
    }
    if (!head.length) groups.pop();
    const simple = groups.every(
      ([first, second]) => first?.kind === 'word' && usable(first.text) && (!second || second.text === '='),
    );

    const body = step(close);
    const end = partner.get(body);
    if (!simple || !usable(name.text) || !is(body, '{') || end === undefined) continue;
    if (tokens[end + 1] && !is(end + 1, '\n', ';')) continue;
    const unsafe = tokens
      .slice(paren, end)
      .some((t) => t.text === '<<-' || t.text === '->>' || (t.kind === 'word' && UNSAFE.has(t.text)));
    if (unsafe) continue;

    found.push({
      binding: {
        name: name.text,
        line: name.line,
        parameters: groups.map(() => 'json' as const),
        signature: `${name.text}=function(${head.join('')})`,
      },
      // Both `}` and `;` are one character long.
      end: tokens[is(end + 1, ';') ? end + 1 : end]!.start + 1,
    });
  }
  return found.filter((d) => seen.get(d.binding.name) === 1);
}

// Arguments are recorded only when decoding their JSON gives back an identical
// R value. The types seen at the first call settle what JSON cannot express
// (integer or double, list or vector), in both record and replay runs.
const PROBE = String.raw`__FA_NAME__ <- base::local(function(.fa_fn) {
  .fa_formals <- as.list(formals(.fa_fn))
  .fa_names <- as.character(names(.fa_formals))
  recording <- "__FA_MODE__" == "record"
  busy <- FALSE
  types <- NULL
  count <- NULL
  bytes <- 0
  token_pattern <- r"---("[^"\\]*+(?:\\.[^"\\]*+)*+"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\[\]{}:,])---"
  escape_pattern <- r"---(\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\.|[^\\]+)---"

  quote_text <- function(x) {
    if (!length(x)) return(character())
    if (any(Encoding(x) == "bytes")) stop("unsupported")
    x <- enc2utf8(x)
    if (!all(validUTF8(x))) stop("unsupported")
    x <- gsub("\\", "\\\\", x, fixed = TRUE)
    x <- gsub("\"", "\\\"", x, fixed = TRUE)
    if (any(grepl("[\\x01-\\x1f]", x, perl = TRUE, useBytes = TRUE))) {
      for (code in 1:31) x <- gsub(intToUtf8(code), sprintf("\\u%04x", code), x, fixed = TRUE)
    }
    paste0("\"", x, "\"")
  }
  special <- function(x) paste0("{\"r:special\":", quote_text(x), "}")
  scalars <- function(x) {
    out <- character(length(x))
    if (is.character(x)) {
      ok <- !is.na(x)
      out[ok] <- quote_text(x[ok])
      out[!ok] <- special("NA")
    } else if (is.logical(x)) {
      out[] <- ifelse(x, "true", "false")
      out[is.na(x)] <- special("NA")
    } else {
      finite <- is.finite(x)
      whole <- finite & x == trunc(x) & abs(x) <= 2^53 - 1
      part <- finite & x != trunc(x)
      wide <- finite & !whole & !part
      out[whole] <- sprintf("%.0f", x[whole])
      out[part] <- sprintf("%.17g", x[part])
      out[wide] <- quote_text(sprintf("%.17g", x[wide]))
      out[!finite] <- special(sprintf("%.17g", x[!finite]))
    }
    out
  }
  # A vector that says its own type, for the places where JSON alone cannot: the columns of a
  # data frame, a matrix, a factor, and whole numbers inside a list.
  typed <- function(x) {
    if (is.factor(x)) {
      if (!identical(class(x), "factor") || !identical(sort(names(attributes(x))), c("class", "levels"))) stop("unsupported")
      return(paste0("{\"r:factor\":{\"levels\":[", paste(quote_text(levels(x)), collapse = ","),
        "],\"codes\":[", paste(scalars(as.integer(x)), collapse = ","), "]}}"))
    }
    if (is.object(x) || !is.null(attributes(x)) || length(x) > 1048576L ||
        !(is.character(x) || is.logical(x) || is.integer(x) || is.double(x))) stop("unsupported")
    if (is.character(x) && sum(nchar(x, "bytes")) > 8388608) stop("unsupported")
    paste0("{\"r:", typeof(x), "\":[", paste(scalars(x), collapse = ","), "]}")
  }
  frame <- function(x) {
    keys <- names(x)
    if (!identical(class(x), "data.frame") || !identical(sort(names(attributes(x))), c("class", "names", "row.names")) ||
        anyNA(keys) || !all(nzchar(keys)) || anyDuplicated(keys)) stop("unsupported")
    rows <- nrow(x)
    columns <- vapply(unclass(x), function(column) {
      if (length(column) != rows) stop("unsupported")
      typed(column)
    }, "", USE.NAMES = FALSE)
    inner <- if (length(keys)) paste0(quote_text(keys), ":", columns, collapse = ",") else ""
    # Rows that were given names, or kept their numbers after a filter, carry them along.
    labels <- if (.row_names_info(x) > 0L) paste0(",\"names\":", typed(attr(x, "row.names"))) else ""
    paste0("{\"r:frame\":{\"rows\":", sprintf("%.0f", rows), ",\"columns\":{", inner, "}", labels, "}}")
  }
  # tag keeps results of different R kinds from looking alike.
  encode <- function(x, tag = FALSE, depth = 0L) {
    if (is.null(x)) return("null")
    if (is.data.frame(x)) return(frame(x))
    if (is.factor(x)) return(typed(x))
    if (is.atomic(x) && !is.object(x) && identical(names(attributes(x)), "dim")) {
      size <- dim(x)
      dim(x) <- NULL
      return(paste0("{\"r:matrix\":{\"dim\":[", paste(size, collapse = ","), "],\"data\":", typed(x), "}}"))
    }
    if (!tag && depth > 1L && is.integer(x) && is.null(attributes(x))) return(typed(x))
    if (is.object(x) || depth > 32L || length(x) > 1048576L || any(names(attributes(x)) != "names") ||
        !(is.list(x) || is.character(x) || is.logical(x) || is.numeric(x))) stop("unsupported")
    if (is.character(x) && sum(nchar(x, "bytes")) > 8388608) stop("unsupported")
    keys <- names(x)
    if (!is.null(keys) && (anyNA(keys) || !all(nzchar(keys)) || anyDuplicated(keys))) stop("unsupported")
    parts <- if (is.list(x)) vapply(x, encode, "", tag, depth + 1L, USE.NAMES = FALSE) else scalars(x)
    if (!is.null(keys)) {
      inner <- if (length(x)) paste0(quote_text(keys), ":", parts, collapse = ",") else ""
      body <- paste0("{", inner, "}")
      return(if (tag && !is.list(x)) paste0("{\"r:vector\":", body, "}") else body)
    }
    if (!is.list(x) && length(x) == 1L) return(parts)
    body <- paste0("[", paste(parts, collapse = ","), "]")
    like_vector <- tag && is.list(x) && length(x) > 1L &&
      all(vapply(x, function(v) is.atomic(v) && length(v) == 1L, TRUE)) &&
      length(unique(vapply(x, mode, ""))) == 1L
    if (like_vector) paste0("{\"r:list\":", body, "}") else body
  }

  unescape <- function(part) {
    if (!startsWith(part, "\\")) return(part)
    if (nchar(part) == 2L) {
      return(switch(substr(part, 2L, 2L), "n" = "\n", "t" = "\t", "r" = "\r", "b" = "\b", "f" = "\f",
        "\"" = "\"", "\\" = "\\", "/" = "/", stop("malformed input")))
    }
    code <- strtoi(substring(part, c(3L, 9L), c(6L, 12L))[seq_len(nchar(part) %/% 6L)], 16L)
    if (length(code) == 2L) code <- 65536L + (code[1L] - 55296L) * 1024L + code[2L] - 56320L
    if (code == 0L || (code >= 55296L && code <= 57343L)) stop("malformed input")
    intToUtf8(code)
  }
  decode <- function(line) {
    # Byte positions keep tokenizing linear; each token is marked UTF-8 again.
    Encoding(line) <- "bytes"
    rest <- gsub(token_pattern, "", line, perl = TRUE, useBytes = TRUE)
    if (!grepl("^[ \t\r]*$", rest, useBytes = TRUE)) stop("malformed input")
    found <- gregexpr(token_pattern, line, perl = TRUE, useBytes = TRUE)[[1L]]
    tokens <- substring(line, found, found + attr(found, "match.length") - 1L)
    Encoding(tokens) <- "UTF-8"
    at <- 0L
    take <- function() {
      at <<- at + 1L
      if (at > length(tokens)) stop("malformed input")
      tokens[[at]]
    }
    string <- function(token) {
      if (!startsWith(token, "\"") || !validUTF8(token)) stop("malformed input")
      body <- substr(token, 2L, nchar(token) - 1L)
      if (!grepl("\\", body, fixed = TRUE)) return(body)
      parts <- regmatches(body, gregexpr(escape_pattern, body, perl = TRUE))[[1L]]
      paste(vapply(parts, unescape, ""), collapse = "")
    }
    node <- function(token, depth) {
      if (depth > 40L) stop("malformed input")
      if (token == "[" || token == "{") {
        end <- if (token == "[") "]" else "}"
        values <- list()
        keys <- character()
        item <- take()
        while (item != end) {
          if (token == "{") {
            keys[length(keys) + 1L] <- string(item)
            if (take() != ":") stop("malformed input")
            item <- take()
          }
          values[length(values) + 1L] <- list(node(item, depth + 1L))
          item <- take()
          if (item == ",") {
            item <- take()
            if (item == end) stop("malformed input")
          } else if (item != end) stop("malformed input")
        }
        if (token == "{") names(values) <- keys
        values
      } else if (token == "true" || token == "false") {
        token == "true"
      } else if (token == "null") {
        NULL
      } else if (startsWith(token, "\"")) {
        string(token)
      } else {
        number <- suppressWarnings(as.double(token))
        if (!is.finite(number) || (number == trunc(number) && abs(number) > 2^53 - 1)) stop("malformed input")
        number
      }
    }
    value <- node(take(), 0L)
    if (at != length(tokens)) stop("malformed input")
    value
  }
  vector_of <- function(kind, items) {
    if (!is.list(items) || !is.null(names(items))) stop("malformed input")
    want <- switch(kind, integer = , double = "double", logical = "logical", character = "character", stop("malformed input"))
    if (!all(vapply(items, function(v) is.atomic(v) && length(v) == 1L && typeof(v) == want, TRUE))) stop("malformed input")
    out <- if (length(items)) unlist(items) else vector(want, 0L)
    if (kind == "integer") {
      if (any(out != trunc(out)) || any(abs(out) > .Machine$integer.max)) stop("malformed input")
      out <- as.integer(out)
    }
    out
  }
  fields <- function(body, ...) {
    if (!is.list(body) || !identical(sort(as.character(names(body))), sort(c(...)))) stop("malformed input")
    body
  }
  # Builds back what typed, frame and the matrix branch of encode wrote.
  revive <- function(tag, body) {
    kind <- substring(tag, 3L)
    if (kind %in% c("integer", "double", "logical", "character")) return(vector_of(kind, body))
    if (kind == "factor") {
      body <- fields(body, "levels", "codes")
      levels <- vector_of("character", body$levels)
      codes <- vector_of("integer", body$codes)
      if (anyDuplicated(levels) || any(codes < 1L) || any(codes > length(levels))) stop("malformed input")
      return(structure(codes, levels = levels, class = "factor"))
    }
    if (kind == "matrix") {
      body <- fields(body, "dim", "data")
      size <- vector_of("integer", as.list(body$dim))
      data <- shape(body$data)
      if (!is.atomic(data) || is.object(data) || length(size) < 1L || any(size < 0L) || prod(size) != length(data)) stop("malformed input")
      dim(data) <- size
      return(data)
    }
    if (kind == "frame") {
      labels <- NULL
      if ("names" %in% names(body)) {
        labels <- shape(body$names)
        if (!(is.integer(labels) || is.character(labels)) || anyNA(labels) || anyDuplicated(labels)) stop("malformed input")
        body$names <- NULL
      }
      body <- fields(body, "rows", "columns")
      rows <- body$rows
      if (!is.null(labels) && length(labels) != rows) stop("malformed input")
      columns <- body$columns
      if (!is.double(rows) || length(rows) != 1L || rows < 0 || rows != trunc(rows) || !is.list(columns) ||
          (length(columns) && is.null(names(columns))) || anyDuplicated(names(columns))) stop("malformed input")
      out <- lapply(columns, function(column) {
        value <- shape(column)
        if (!is.atomic(value) || !is.null(dim(value)) || length(value) != rows) stop("malformed input")
        value
      })
      attr(out, "names") <- as.character(names(columns))
      attr(out, "row.names") <- if (is.null(labels)) .set_row_names(as.integer(rows)) else labels
      class(out) <- "data.frame"
      return(out)
    }
    stop("malformed input")
  }
  shape <- function(x, type = "") {
    if (is.list(x) && length(x) == 1L && !is.null(names(x)) && startsWith(names(x), "r:")) return(revive(names(x), x[[1L]]))
    if (!is.list(x)) {
      whole <- type == "integer" && is.double(x) && all(x == trunc(x)) && all(abs(x) <= .Machine$integer.max)
      return(if (whole) as.integer(x) else x)
    }
    if (!is.null(names(x))) return(lapply(x, shape))
    if (!length(x)) return(if (type %in% c("logical", "integer", "double", "character")) vector(type, 0L) else list())
    kinds <- unique(vapply(x, function(v) if (is.atomic(v) && length(v) == 1L) typeof(v) else "", ""))
    if (type != "list" && length(kinds) == 1L && nzchar(kinds)) shape(unlist(x), type) else lapply(x, shape)
  }
  restore <- function(line) {
    parsed <- decode(line)
    if (!is.list(parsed) || !is.null(names(parsed))) stop("malformed input")
    lapply(seq_along(parsed), function(i) shape(parsed[[i]], if (i <= length(types)) types[[i]] else ""))
  }

  # A slot is a one-element list, or NULL when the value cannot be known.
  slots <- function(values) lapply(.fa_names, function(name) {
    if (name %in% names(values)) return(values[name])
    default <- .fa_formals[name]
    if (is.null(default[[1L]]) || is.atomic(default[[1L]])) default else NULL
  })
  kind <- function(slot) if (is.null(slot)) "" else typeof(slot[[1L]])
  put <- function(path, text) {
    connection <- file(path, "ab")
    on.exit(close(connection))
    writeBin(charToRaw(text), connection)
  }

  .fa_run <- function(frame) {
    given <- .fa_names[!vapply(.fa_names, function(name) eval(call("missing", as.name(name)), frame), TRUE)]
    forward <- lapply(given, as.name)
    names(forward) <- given
    original <- as.call(c(list(quote(.fa_fn)), forward))
    if (busy || (recording && !is.null(count) && count >= 16L)) return(eval(original, frame))
    values <- lapply(given, get, envir = frame, inherits = FALSE)
    names(values) <- given
    full <- slots(values)

    if (!recording) {
      types <<- vapply(full, kind, "")
      busy <<- TRUE
      status <- tryCatch({
        input <- Sys.getenv("FAST_ANYTHING_INPUT")
        output <- Sys.getenv("FAST_ANYTHING_OUTPUT")
        if (!nzchar(input) || !nzchar(output)) stop("missing probe paths")
        for (line in readLines(input, encoding = "UTF-8", warn = FALSE)) {
          line <- trimws(line)
          if (!nzchar(line)) next
          result <- do.call(.fa_fn, restore(line), quote = TRUE)
          # R values are copied on modification: the arguments cannot change.
          put(output, paste0("{\"value\":", encode(result, TRUE), ",\"after\":", line, "}\n"))
        }
        0L
      }, error = function(e) 70L)
      quit(save = "no", status = status, runLast = FALSE)
    }

    if (is.null(types)) types <<- vapply(full, kind, "")
    path <- Sys.getenv("FAST_ANYTHING_OUTPUT")
    if (is.null(count)) {
      found <- nzchar(path) && file.exists(path)
      count <<- if (found) length(readLines(path, warn = FALSE)) else 0L
      bytes <<- if (found) file.size(path) else 0
    }
    args <- NULL
    if (nzchar(path) && count < 16L && !any(vapply(full, is.null, TRUE))) {
      args <- tryCatch(suppressWarnings({
        plain <- lapply(full, "[[", 1L)
        text <- encode(plain)
        if (nchar(text, "bytes") <= 2097152 && identical(restore(text), plain)) text
      }), error = function(e) NULL)
    }
    if (is.null(args)) return(eval(original, frame))

    busy <<- TRUE
    on.exit(busy <<- FALSE)
    start <- as.double(Sys.time())
    result <- withVisible(eval(original, frame))
    ns <- max(0, round((as.double(Sys.time()) - start) * 1e9))
    tryCatch(suppressWarnings({
      text <- paste0("{\"args\":", args, ",\"value\":", encode(result$value, TRUE),
        ",\"after\":", args, ",\"ns\":", sprintf("%.0f", ns), "}\n")
      size <- nchar(text, "bytes")
      if (bytes + size <= 8388608) {
        put(path, text)
        count <<- count + 1L
        bytes <<- bytes + size
      }
    }), error = function(e) NULL)
    if (result$visible) result$value else invisible(result$value)
  }

  .fa_wrapper <- function() .fa_run(base::environment())
  formals(.fa_wrapper) <- formals(.fa_fn)
  .fa_wrapper
}, base::new.env(parent = base::baseenv()))(__FA_NAME__)`;

export const r: Adapter = {
  languages: ['r'],
  discover: (text, file) => definitions(text, file).map((d) => d.binding),
  instrument(text, file, target, mode) {
    if (text.includes('.fa_fn')) return undefined;
    const found = definitions(text, file).find(
      ({ binding }) =>
        binding.name === target.name &&
        binding.line === target.line &&
        binding.signature === target.signature,
    );
    if (!found) return undefined;
    const probe = PROBE.replaceAll('__FA_NAME__', () => target.name).replace('__FA_MODE__', mode);
    return `${text.slice(0, found.end)}\n${probe}\n${text.slice(found.end)}`;
  },
};
