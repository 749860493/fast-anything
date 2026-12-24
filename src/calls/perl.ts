import type { ProbeMode } from './types.js';
import { entryAdapter, type Site } from './scripting/source.js';
import { declarations, params, tokens, type Token } from './dynamic/source.js';
import { codec } from './dynamic/perl.js';

type PerlSite = Site & { sourceArgs: string };

function classic(ts: Token[], start: number) {
  const at = (i: number) => ts[i]?.value;
  if (at(start) === 'my') {
    const list = params(ts, start + 1, true);
    if (list && at(list.close + 1) === '=' && at(list.close + 2) === '@_' && at(list.close + 3) === ';')
      return list.names;
    const names: string[] = [];
    let i = start;
    while (
      at(i) === 'my' &&
      /^\$[a-z_]\w*$/i.test(at(i + 1) ?? '') &&
      at(i + 2) === '=' &&
      at(i + 3) === 'shift'
    ) {
      names.push(at(i + 1)!);
      i += 4;
      if (at(i) === '@_') i++;
      if (at(i) !== ';' || names.length > 32) return;
      i++;
    }
    if (names.length) return names;
  }
  // Also accept direct, fixed access through $_[0] .. $_[9].
  let arity = 0;
  for (let i = start; ts[i]?.depth; i++) {
    if (at(i) === '@_' || at(i) === 'shift') return;
    if (at(i) !== '$_') continue;
    if (at(i + 1) !== '[' || !/^\d$/.test(at(i + 2) ?? '') || at(i + 3) !== ']') return;
    arity = Math.max(arity, 1 + Number(at(i + 2)));
  }
  if (arity) return Array.from({ length: arity }, (_, i) => '$_[' + i + ']');
}

function perlSites(text: string) {
  const ts = tokens(text, 'perl');
  if (
    ts.some(
      (t, i) =>
        /^(?:package|wantarray|caller|goto|AUTOLOAD|BEGIN|UNITCHECK|CHECK|INIT|END|eval|tie)$/.test(
          t.value,
        ) ||
        (t.value === '*' && ts[i + 2]?.value === '='),
    )
  )
    return [];
  return declarations<PerlSite>(ts, 'sub', (i, name) => {
    if (i > 0 && ![';', '}'].includes(ts[i - 1]!.value)) return;
    const list = params(ts, i + 2, true);
    const open = list ? list.close + 1 : i + 2;
    if (ts[open]?.value !== '{') return;
    const names = list?.names ?? classic(ts, open + 1);
    if (!names?.length || new Set(names).size !== names.length) return;
    const signature = name + (list ? '(' : '@(') + names.join(',') + ')';
    return {
      entry: ts[open]!.end,
      names,
      sourceArgs: list ? names.join(',') : '@_',
      binding: { name, line: ts[i]!.line, signature, parameters: names.map(() => 'json') },
    };
  });
}

function emit(site: PerlSite, mode: ProbeMode) {
  const record = mode === 'record';
  const n = site.names.length;
  const call = '&' + site.binding.name;
  return String.raw`
  if (!$main::__fa_probe_busy${record ? ' && ($main::__fa_probe_count || 0) < 16' : ''}) {
    local $main::__fa_probe_busy = 1;
    require JSON::PP;
    require B;
    require Scalar::Util;
    my $__fa_probe_json = JSON::PP->new->allow_nonref->utf8->max_depth(16)->allow_bignum;
    ${codec}
    my $__fa_probe_write = sub {
      my ($row) = @_;
      open(my $file, '>>:raw', $ENV{FAST_ANYTHING_OUTPUT}) or exit 86;
      flock($file,2) or exit 86;
      if ((-s $file) + length($row) + 1 <= ${record ? 8388608 : 33554432}) {
        print {$file} $row, "\n" or exit 86;
      } else { ${record ? '$main::__fa_probe_count = 16;' : 'exit 86;'} }
      close($file) or exit 86;
    };
    ${
      record
        ? String.raw`
    my $__fa_probe_args = [${site.sourceArgs}];
    my $__fa_probe_before = $__fa_probe_encode->($__fa_probe_args,1);
    if (@$__fa_probe_args == ${n} && defined($__fa_probe_before) && length($__fa_probe_before) <= 2097152) {
      my $__fa_probe_list = wantarray;
      if (defined $__fa_probe_list) {
        my @__fa_probe_results;
        if ($__fa_probe_list) { @__fa_probe_results = ${call}(${site.sourceArgs}); }
        else { @__fa_probe_results = (scalar ${call}(${site.sourceArgs})); }
        if (@__fa_probe_results == 1) {
          my $__fa_probe_after = $__fa_probe_encode->([${site.sourceArgs}],0);
          my $__fa_probe_value = $__fa_probe_encode->($__fa_probe_results[0],0);
          if (defined($__fa_probe_after) && defined($__fa_probe_value)) {
            $__fa_probe_write->('{"args":'.$__fa_probe_before.',"after":'.$__fa_probe_after.',"value":'.$__fa_probe_value.'}');
            ++$main::__fa_probe_count;
          }
        }
        return @__fa_probe_results if $__fa_probe_list;
        return $__fa_probe_results[0];
      }
      $__fa_probe_write->('{"args":'.$__fa_probe_before.'}');
      ++$main::__fa_probe_count;
    }`
        : String.raw`
    open(my $__fa_probe_file, '<:raw', $ENV{FAST_ANYTHING_INPUT}) or exit 86;
    local $/ = "\n";
    while (defined(my $__fa_probe_line = readline($__fa_probe_file))) {
      $__fa_probe_line =~ s/\r?\n\z//;
      exit 86 if length($__fa_probe_line) > 2097152;
      my $__fa_probe_args = eval { $__fa_probe_json->decode($__fa_probe_line) };
      exit 86 unless ref($__fa_probe_args) eq 'ARRAY' && @$__fa_probe_args == ${n} && defined $__fa_probe_encode->($__fa_probe_args,1);
      my $__fa_probe_ret = scalar ${call}(@$__fa_probe_args);
      my $__fa_probe_after = $__fa_probe_encode->($__fa_probe_args,0);
      my $__fa_probe_value = $__fa_probe_encode->($__fa_probe_ret,0);
      exit 86 unless defined($__fa_probe_after) && defined($__fa_probe_value);
      $__fa_probe_write->('{"after":'.$__fa_probe_after.',"value":'.$__fa_probe_value.'}');
    }
    close($__fa_probe_file) or exit 86;
    exit 0;`
    }
  }`;
}
export const perl = entryAdapter('perl', perlSites, emit);
