use std.textio.all;

entity bench is
end entity;

architecture sim of bench is
  signal a, b : natural range 0 to 255;
  signal total : natural range 0 to 511;
begin
  dut : entity work.add_bytes port map (a, b, total);

  process
    file vectors : text open read_mode is "vectors.txt";
    variable row, answer : line;
    variable x, y : integer;
  begin
    while not endfile(vectors) loop
      readline(vectors, row);
      read(row, x);
      read(row, y);
      a <= x;
      b <= y;
      wait for 1 ns;
      write(answer, total);
      writeline(output, answer);
    end loop;
    wait;
  end process;
end architecture;
