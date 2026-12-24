// Inspect a private scalar copy before any numeric or string coercion.
// Reject dual-valued inputs when their meaning depends on Perl context.
export const codec = String.raw`
    my $__fa_probe_encode = sub {
      my ($root,$before) = @_;
      my $ok = 1;
      my %seen;
      my $budget = $before ? 2097152 : 8388608;
      my $visit = sub {
        my ($self,$v,$depth) = @_;
        if ($depth >= 16 || --$budget < 0) { $ok = 0; return undef; }
        return undef unless defined $v;
        if (ref $v) {
          return $v if JSON::PP::is_bool($v);
          if (ref($v) ne 'ARRAY' || Scalar::Util::blessed($v) || tied(@$v) || @$v > 300000 || @$v > $budget) {
            $ok = 0; return undef;
          }
          my $id = Scalar::Util::refaddr($v);
          if ($seen{$id}++) { $ok = 0; return undef; }
          my @copy;
          for my $item (@$v) {
            push @copy, $self->($self,$item,$depth+1);
            return undef unless $ok;
          }
          delete $seen{$id} unless $before;
          return \@copy;
        }
        my $flags = B::svref_2object(\$v)->FLAGS;
        if ($flags & B::SVf_POK()) {
          if ($flags & (B::SVf_IOK() | B::SVf_NOK())) {
            return $v if $__fa_probe_json->encode($v) =~ /\A(?:true|false)\z/;
            $ok = 0; return undef;
          }
          $budget -= length($v);
          if ($budget < 0 || !utf8::valid($v) || $v =~ /[\x{D800}-\x{DFFF}\x{110000}-\x{7FFFFFFF}]/) {
            $ok = 0; return undef;
          }
          return "$v";
        }
        if ($flags & B::SVf_IOK()) {
          return 0+$v if $v >= -9007199254740991 && $v <= 9007199254740991;
          return "$v" unless $before;
        }
        $ok = 0;
        return undef;
      };
      my $copy = $visit->($visit,$root,0);
      return $ok ? $__fa_probe_json->encode($copy) : undef;
    };`;
