import type { Procedure } from '../fortran.js';
import type { ProbeMode } from '../types.js';

const common = (mode: ProbeMode) => `module fav4codec
implicit none
integer(8), parameter :: fav4safe=9007199254740991_8
character(:), allocatable :: fav4buf
integer :: fav4n=0, fav4bytes=0, fav4count=0
logical :: fav4busy=.false., fav4ok=.true., fav4input=.false.
${mode === 'replay' ? 'character(:),allocatable :: fav4data\ninteger :: fav4pos=1' : ''}
contains
subroutine fav4put(s)
 character(*), intent(in) :: s
 if (.not.fav4ok) return
 if (fav4n+len(s)>len(fav4buf)) then
   fav4ok=.false.
   return
 endif
 fav4buf(fav4n+1:fav4n+len(s))=s
 fav4n=fav4n+len(s)
end subroutine
subroutine fav4number(x)
 integer(8), intent(in) :: x
 character(22) :: s
 if (.not.fav4ok) return
 write(s,'(i0)') x
 if (x>fav4safe.or.x< -fav4safe) then
   if (fav4input) fav4ok=.false.
   call fav4put('"'//trim(s)//'"')
 else
   call fav4put(trim(s))
 endif
end subroutine
subroutine fav4save()
 character(32768) :: path
 integer :: unit,stat,closed
 call fav4put(achar(10))
 if (fav4bytes+fav4n>len(fav4buf)) fav4ok=.false.
 if (.not.fav4ok) return
 call get_environment_variable('FAST_ANYTHING_OUTPUT',path,status=stat)
 if (stat==0) open(newunit=unit,file=trim(path),action='write',access='stream',form='unformatted',position='append',iostat=stat)
 if (stat==0) then
   write(unit,iostat=stat) fav4buf(:fav4n)
   close(unit,iostat=closed)
   if (closed/=0) stat=closed
 endif
 fav4ok=stat==0
 if (fav4ok) then
   fav4bytes=fav4bytes+fav4n
   fav4count=fav4count+1
 endif
end subroutine
`;

const reader = `
subroutine fav4load()
 character(32768) :: path
 integer :: unit,stat
 integer(8) :: n
 call get_environment_variable('FAST_ANYTHING_INPUT',path,status=stat)
 if (stat/=0) call fav4fail()
 open(newunit=unit,file=trim(path),action='read',access='stream',form='unformatted',status='old',iostat=stat)
 if (stat/=0) call fav4fail()
 inquire(unit=unit,size=n)
 if (n<1.or.n>16777216) call fav4fail()
 allocate(character(n)::fav4data)
 read(unit,iostat=stat) fav4data
 close(unit)
 if (stat/=0) call fav4fail()
end subroutine
subroutine fav4fail()
 stop 1,quiet=.true.
end subroutine
subroutine fav4expect(c)
 character, intent(in) :: c
 if (fav4pos>len(fav4data)) call fav4fail()
 if (fav4data(fav4pos:fav4pos)/=c) call fav4fail()
 fav4pos=fav4pos+1
end subroutine
function fav4extent() result(n)
 integer :: n,i
 call fav4expect('[')
 n=0
 do i=fav4pos,len(fav4data)
   if (fav4data(i:i)==']') then
     if (i/=fav4pos) n=n+1
     if (n>300000) call fav4fail()
     return
   endif
   if (fav4data(i:i)==',') n=n+1
 enddo
 call fav4fail()
end function
function fav4read(lim) result(x)
 integer(8), intent(in) :: lim
 integer(8) :: x
 integer :: first,digits,stat
 first=fav4pos
 if (first>len(fav4data)) call fav4fail()
 if (fav4data(first:first)=='-') fav4pos=fav4pos+1
 digits=fav4pos
 do while (fav4pos<=len(fav4data))
   if (index('0123456789',fav4data(fav4pos:fav4pos))==0) exit
   fav4pos=fav4pos+1
 enddo
 if (digits==fav4pos.or.fav4pos-digits>16) call fav4fail()
 if (fav4pos-digits>1.and.fav4data(digits:digits)=='0') call fav4fail()
 read(fav4data(first:fav4pos-1),*,iostat=stat) x
 if (stat/=0) call fav4fail()
 if (x< -fav4safe.or.x>fav4safe.or.x< -lim-1_8.or.x>lim) call fav4fail()
end function
`;

function emit(site: Procedure, names: string[]) {
  return [
    "call fav4put('[')",
    ...site.args.map(({ size }, i) => {
      const x = names[i]!;
      const comma = i ? "call fav4put(',')\n" : '';
      return (
        comma +
        (size === undefined
          ? `call fav4number(int(${x},8))`
          : `
if (size(${x})>300000) fav4ok=.false.
call fav4put('[')
do fav4i=1,size(${x})
 if (.not.fav4ok) exit
 if (fav4i>1) call fav4put(',')
 call fav4number(int(${x}(fav4i),8))
enddo
call fav4put(']')`)
      );
    }),
    "call fav4put(']')",
  ].join('\n');
}

function replay(site: Procedure, run: (args: string[]) => string, answer: (args: string[]) => string) {
  const aliases = site.args.map((_, i) => 'fav4a' + i);
  const defs = site.args.map(
    ({ type, size }, i) =>
      `${type}${size === undefined ? '' : ',allocatable'} :: ${aliases[i]}${size === undefined ? '' : '(:)'}`,
  );
  const read = site.args.map(({ size }, i) => {
    const x = aliases[i]!;
    const number = `int(fav4read(int(huge(${x}),8)),kind=kind(${x}))`;
    return (
      (i ? "call fav4expect(',')\n" : '') +
      (size === undefined
        ? `${x}=${number}`
        : `
fav4len=fav4extent()
${typeof size === 'number' ? `if (fav4len/=${size}) call fav4fail()` : ''}
if (allocated(${x})) deallocate(${x})
allocate(${x}(fav4len))
do fav4i=1,fav4len
 if (fav4i>1) call fav4expect(',')
 ${x}(fav4i)=${number}
enddo
call fav4expect(']')`)
    );
  });
  return `
${defs.join('\n')}
integer :: fav4len,fav4first
if (fav4busy) then
 ${run(site.args.map((a) => a.name))}
 return
endif
fav4busy=.true.
allocate(character(33554432)::fav4buf)
call fav4load()
do while (fav4pos<=len(fav4data))
 if (fav4count>=48) call fav4fail()
 fav4first=fav4pos
 call fav4expect('[')
 ${read.join('\n')}
 call fav4expect(']')
 if (fav4pos-fav4first>2097152) call fav4fail()
 if (fav4pos<=len(fav4data)) then
   if (fav4data(fav4pos:fav4pos)==achar(13)) fav4pos=fav4pos+1
   call fav4expect(achar(10))
 endif
 ${run(aliases)}
 fav4n=0
 call fav4put('{')
 ${answer(aliases)}
 if (.not.fav4ok) call fav4fail()
enddo
stop,quiet=.true.
`;
}

export function fortranProbe(text: string, site: Procedure, mode: ProbeMode) {
  const lines = text.split(/\r?\n/);
  const names = site.args.map((a) => a.name);
  const procedure = site.result ? 'function' : 'subroutine';
  const name = site.binding.name;
  const run = (args: string[]) =>
    `${site.result ? 'fav4result=' : 'call '}fav4original(${args.join(', &\n & ')})`;
  const answer = (args: string[]) => `
call fav4put('"value":')
${site.result ? 'call fav4number(int(fav4result,8))' : `call fav4put('null')`}
call fav4put(',"after":')
${emit(site, args)}
call fav4put('}')
call fav4save()`;
  const decls = site.args.map(
    ({ name, type, intent, size }) =>
      type +
      (intent ? ',intent(' + intent + ')' : '') +
      ' :: ' +
      name +
      (size === undefined ? '' : '(' + size + ')'),
  );
  const record = `
if (fav4busy.or.fav4count>=16) then
 ${run(names)}
 return
endif
fav4busy=.true.
if (.not.allocated(fav4buf)) allocate(character(8388608)::fav4buf)
fav4n=0
fav4ok=.true.
fav4input=.true.
call fav4put('{"args":')
${emit(site, names)}
if (fav4n-8>2097152) fav4ok=.false.
fav4input=.false.
${run(names)}
call fav4put(',')
${answer(names)}
fav4busy=.false.
`;
  const wrapper = `${procedure} ${name}(${names.join(', &\n & ')})${site.result ? ' result(fav4result)' : ''}
use fav4codec
implicit none
${decls.join('\n')}
${site.result ? site.result + ' :: fav4result' : ''}
${site.external ? (site.result ? site.result + ', ' : '') + 'external :: fav4original' : ''}
integer :: fav4i
${mode === 'record' ? record : replay(site, run, answer)}
end ${procedure} ${name}
`;
  lines[site.first] = wrapper + site.header;
  lines[site.last] = 'end ' + procedure + ' fav4original';
  const codec = common(mode) + (mode === 'record' ? '' : reader);
  return codec + 'end module fav4codec\n' + lines.join('\n');
}
