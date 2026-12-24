// Count enabled flags in a 32-bit mask on x86-64.
.text
.globl flag_count
flag_count:
#ifndef _WIN32
    movl %edi, %ecx
#endif
    xorl %eax, %eax
.Lnext:
    shrl $1, %ecx
    adcl $0, %eax
    testl %ecx, %ecx
    jnz .Lnext
    ret
#ifdef __linux__
.section .note.GNU-stack,"",@progbits
#endif
