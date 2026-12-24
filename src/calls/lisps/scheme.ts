import { lispAdapter } from './source.js';

// Both Chez and Racket have the necessary ports and exact arithmetic.
// The only accepted input syntax is decimal integers and compact JSON lists.
const reader = String.raw`
(define (__fa_probe_read text)
  (let ((pos 0) (n (string-length text)))
    (define (peek) (if (< pos n) (char->integer (string-ref text pos)) -1))
    (define (eat c) (and (= c (peek)) (begin (set! pos (+ 1 pos)) #t)))
    (define (integer-token)
      (let ((negative (eat 45)))
        (let loop ((count 0) (value 0))
          (let ((c (peek)))
            (cond
              ((<= 48 c 57)
               (when (or (and (> count 0) (= value 0)) (>= count 16)) (exit 86))
               (set! pos (+ pos 1))
               (loop (+ count 1) (+ (* value 10) (- c 48))))
              ((or (= count 0) (> value 9007199254740991)) (exit 86))
              (negative (- value))
              (else value))))))
    (define (parse depth)
      (when (>= depth 16) (exit 86))
      (if (eat 91)
          (if (eat 93) '()
              (let loop ((out '()) (size 0))
                (when (>= size 300000) (exit 86))
                (let ((items (cons (parse (+ depth 1)) out)))
                  (cond ((eat 44) (loop items (+ size 1)))
                        ((eat 93) (reverse items))
                        (else (exit 86))))))
          (integer-token)))
    (when (> n 2097153) (exit 86))
    (let ((args (parse 0)))
      (when (> pos 2097152) (exit 86))
      (eat 13)
      (unless (and (= n pos) (list? args)) (exit 86))
      args)))`;

export function schemeAdapter(language: 'racket' | 'scheme') {
  const racket = language === 'racket';
  return lispAdapter(language, (site, mode) => {
    const record = mode === 'record';
    const {
      binding: { name },
      args,
    } = site;
    const helpers = String.raw`
(define __fa_probe_busy #f)
(define __fa_probe_count 0)
(define (__fa_probe_encode root before)
  (call-with-current-continuation
    (lambda (skip)
      (let ((out (open-output-string))
            (seen (${racket ? 'make-hasheq' : 'make-eq-hashtable'}))
            (budget (if before 2097152 8388608)))
        (define (walk v depth)
          (set! budget (- budget 1))
          (when (or (< budget 0) (>= depth 16)) (skip #f))
          (cond
            ((and (integer? v) (exact? v))
             (cond ((<= (abs v) 9007199254740991) (display v out))
                   (before (skip #f))
                   (else (write (number->string v) out))))
            ((and (not before) (boolean? v)) (display (if v "true" "false") out))
            ((list? v)
             (display "[" out)
             (let loop ((xs v) (size 0))
               (unless (null? xs)
                 (when (>= size 300000) (skip #f))
                 (when before
                   (when (${racket ? 'hash-has-key?' : 'hashtable-contains?'} seen xs) (skip #f))
                   (${racket ? 'hash-set!' : 'hashtable-set!'} seen xs #t))
                 (when (> size 0) (display "," out))
                 (walk (car xs) (+ depth 1))
                 (loop (cdr xs) (+ size 1))))
             (display "]" out))
            (else (skip #f))))
        (walk root 0)
        (get-output-string out)))))

(define (__fa_probe_write row)
  (let* ((path (getenv "FAST_ANYTHING_OUTPUT"))
         (size (if (file-exists? path) ${racket ? '(file-size path)' : '(call-with-input-file path file-length)'} 0)))
    (if (> (+ size (string-length row) 1) ${record ? 8388608 : 33554432})
        ${record ? '(set! __fa_probe_count 16)' : '(exit 86)'}
        (let ((out (open-output-file path ${racket ? "#:exists 'append" : "'append"})))
          (display row out)
          (display "\n" out)
          (close-output-port out)))))
${
  record
    ? String.raw`
(define (__fa_probe_dispatch fn . args)
  (let* ((before (__fa_probe_encode args #t))
         (value (dynamic-wind (lambda () (set! __fa_probe_busy #t))
                              (lambda () (apply fn args))
                              (lambda () (set! __fa_probe_busy #f)))))
    (when (and before (<= (string-length before) 2097152))
      (let ((after (__fa_probe_encode args #f)) (result (__fa_probe_encode value #f)))
        (when (and after result)
          (__fa_probe_write (string-append "{\"args\":" before ",\"after\":" after ",\"value\":" result "}"))
          (set! __fa_probe_count (+ 1 __fa_probe_count)))))
    value))`
    : String.raw`
${reader}
(define (__fa_probe_dispatch fn . ignored)
  (set! __fa_probe_busy #t)
  (call-with-input-file (getenv "FAST_ANYTHING_INPUT")
    (lambda (in)
      (let loop ()
        (let ((line (${racket ? "read-line in 'any" : 'get-line in'})))
          (unless (eof-object? line)
            (let ((args (__fa_probe_read line)))
              (unless (= (length args) ${args.length}) (exit 86))
              (let* ((value (apply fn args))
                     (after (__fa_probe_encode args #f))
                     (result (__fa_probe_encode value #f)))
                (unless (and after result) (exit 86))
                (__fa_probe_write (string-append "{\"after\":" after ",\"value\":" result "}"))))
            (loop))))))
  (exit 0))`
}
`;
    const guard = record ? '(or __fa_probe_busy (>= __fa_probe_count 16))' : '__fa_probe_busy';
    return {
      helpers,
      before: `(if ${guard}\n  (let () `,
      after: `)\n  (__fa_probe_dispatch ${name} ${args.join(' ')}))`,
    };
  });
}
