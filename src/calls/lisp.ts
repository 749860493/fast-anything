import { lispAdapter } from './lisps/source.js';

// Parse only the numeric list grammar. Never give captured data to the
// Common Lisp reader, even with reader evaluation disabled.
const reader = String.raw`
(defun __fa_probe_read (text)
  (let ((pos 0) (n (length text)))
    (labels
      ((peek-code () (if (< pos n) (char-code (char text pos)) -1))
       (consume (code) (when (= (peek-code) code) (incf pos) t))
       (integer-token ()
         (let ((negative (consume 45)) (v 0) (count 0))
           (loop while (<= 48 (peek-code) 57) do
             (when (or (>= count 16) (and (plusp count) (zerop v))) (sb-ext:exit :code 86))
             (setf v (+ (* v 10) (- (peek-code) 48)))
             (incf count)
             (incf pos))
           (when (or (zerop count) (> v 9007199254740991)) (sb-ext:exit :code 86))
           (if negative (- v) v)))
       (parse-item (depth)
         (when (>= depth 16) (sb-ext:exit :code 86))
         (if (consume 91)
             (unless (consume 93)
               (loop for index from 0
                     do (when (>= index 300000) (sb-ext:exit :code 86))
                     collect (parse-item (1+ depth)) into items
                     until (consume 93)
                     do (unless (consume 44) (sb-ext:exit :code 86))
                     finally (return items)))
             (integer-token))))
      (when (> n 2097153) (sb-ext:exit :code 86))
      (let ((args (parse-item 0)))
        (when (> pos 2097152) (sb-ext:exit :code 86))
        (consume 13)
        (unless (and (= pos n) (listp args)) (sb-ext:exit :code 86))
        args))))`;

export const lisp = lispAdapter('lisp', (site, mode) => {
  const record = mode === 'record';
  const helpers = String.raw`
(defparameter *__fa_probe_busy* nil)
(defparameter *__fa_probe_count* 0)

(defun __fa_probe_encode (value before)
  (let ((seen (make-hash-table :test #'eq)) (budget (if before 2097152 8388608)))
    (with-output-to-string (out)
      (labels
        ((walk (v depth)
           (when (or (minusp (decf budget)) (>= depth 16)) (return-from __fa_probe_encode nil))
           (cond
             ((integerp v)
              (cond ((<= (abs v) 9007199254740991) (format out "~D" v))
                    (before (return-from __fa_probe_encode nil))
                    (t (format out "\"~D\"" v))))
             ((and (not before) (eq v t)) (write-string "true" out))
             ((listp v)
              (write-char #\[ out)
              (loop with cursor = v for count from 0
                    until (null cursor)
                    do (unless (and (consp cursor) (< count 300000) (not (gethash cursor seen)))
                         (return-from __fa_probe_encode nil))
                       (setf (gethash cursor seen) t)
                       (when (plusp count) (write-char #\, out))
                       (walk (car cursor) (1+ depth))
                       (setf cursor (cdr cursor)))
              (unless before (loop for tail on v do (remhash tail seen)))
              (write-char #\] out))
             (t (return-from __fa_probe_encode nil)))))
        (walk value 0)))))

(defun __fa_probe_write (row)
  (with-open-file (out (sb-ext:posix-getenv "FAST_ANYTHING_OUTPUT")
                       :direction :output :if-exists :append :if-does-not-exist :create
                       :external-format :utf-8)
    (if (<= (+ (file-length out) (length row) 1) ${record ? 8388608 : 33554432})
        (write-line row out)
        ${record ? '(setf *__fa_probe_count* 16)' : '(sb-ext:exit :code 86)'})))

${
  record
    ? String.raw`
(defun __fa_probe_dispatch (fn &rest args)
  (let* ((*__fa_probe_busy* t)
         (before (__fa_probe_encode args t))
         (results (multiple-value-list (apply fn args))))
    (when (and before (<= (length before) 2097152) (= (length results) 1))
      (let ((after (__fa_probe_encode args nil)) (value (__fa_probe_encode (car results) nil)))
        (when (and after value)
          (__fa_probe_write (format nil "{\"args\":~A,\"after\":~A,\"value\":~A}" before after value))
          (incf *__fa_probe_count*))))
    (values-list results)))`
    : String.raw`
${reader}
(defun __fa_probe_dispatch (fn &rest ignored)
  (declare (ignore ignored))
  (let ((*__fa_probe_busy* t))
    (with-open-file (in (sb-ext:posix-getenv "FAST_ANYTHING_INPUT") :external-format :utf-8)
      (loop for line = (read-line in nil nil)
            while line
            do (let ((args (__fa_probe_read line)))
                 (unless (= (length args) ${site.args.length}) (sb-ext:exit :code 86))
                 (let* ((results (multiple-value-list (apply fn args)))
                        (after (__fa_probe_encode args nil))
                        (value (__fa_probe_encode (car results) nil)))
                   (unless (and after value (= (length results) 1)) (sb-ext:exit :code 86))
                   (__fa_probe_write (format nil "{\"after\":~A,\"value\":~A}" after value))))))
    (sb-ext:exit :code 0)))`
}
`;
  const guard = record ? '(or *__fa_probe_busy* (>= *__fa_probe_count* 16))' : '*__fa_probe_busy*';
  return {
    helpers,
    before: `(if ${guard}\n  (progn `,
    after: `)\n  (__fa_probe_dispatch #'${site.binding.name} ${site.args.join(' ')}))`,
  };
});
