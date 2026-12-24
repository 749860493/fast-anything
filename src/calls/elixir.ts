import { beam } from './functional/beam.js';

export const elixir = beam('elixir', ({ binding, params }, mode) => {
  const args = params.join(', '),
    call = binding.name + '(' + args + ')';
  const values = params.map((_, i) => 'fa_calls_v4_arg' + i).join(', ');
  const record = mode === 'record';
  const branch = record
    ? `try do
        fa_calls_v4_args = fa_calls_v4_capture([${args}])
        fa_calls_v4_time = :erlang.monotonic_time(:nanosecond)
        fa_calls_v4_value = ${call}
        fa_calls_v4_save(fa_calls_v4_args,fa_calls_v4_value,:erlang.monotonic_time(:nanosecond)-fa_calls_v4_time)
        fa_calls_v4_value
      after
        :ets.delete(:fa_calls_v4_gate,:busy)
      end`
    : `try do
        {:ok,fa_calls_v4_file} = :file.open(:os.getenv(~c"FAST_ANYTHING_INPUT"),[:read,:binary,:raw])
        fa_calls_v4_read(fa_calls_v4_file)
        :ok = :file.close(fa_calls_v4_file)
        :erlang.halt(0)
      catch
        _,_ -> :erlang.halt(2)
      end`;
  return `def ${call} do
    if fa_calls_v4_claim() do
      ${branch}
    else
      fa_calls_v4_original(${args})
    end
  end
${codec}
${
  record
    ? writer
    : `
  defp fa_calls_v4_read(file) do
    case :file.read_line(file) do
      :eof -> :ok
      {:ok,line} when byte_size(line) <= 2097154 ->
        [${values}] = args = :json.decode(line)
        true = fa_calls_v4_valid(args)
        result = ${binding.name}(${values})
        fa_calls_v4_append(%{value: fa_calls_v4_value(result), after: args},33554432)
        fa_calls_v4_read(file)
    end
  end
`
}
  defp fa_calls_v4_original`;
});

const codec = `
  defp fa_calls_v4_claim() do
    table = :fa_calls_v4_gate
    if :ets.whereis(table) == :undefined do
      try do
        :ets.new(table,[:named_table,:public,:set])
      rescue
        ArgumentError -> :ok
      end
    end
    :ets.lookup_element(table,:attempts,2,0) < 64 and
      :ets.lookup_element(table,:records,2,0) < 16 and :ets.insert_new(table,{:busy,true})
  end

  defp fa_calls_v4_int(x), do: is_integer(x) and x >= -9007199254740991 and x <= 9007199254740991
  defp fa_calls_v4_arg(x) when is_list(x), do: length(x) <= 300000 and :lists.all(&fa_calls_v4_int/1,x)
  defp fa_calls_v4_arg(x) when is_binary(x), do: byte_size(x) <= 2097152
  defp fa_calls_v4_arg(x), do: is_boolean(x) or fa_calls_v4_int(x)
  defp fa_calls_v4_valid(args) do
    :lists.all(&fa_calls_v4_arg/1,args) and :erlang.iolist_size(:json.encode(args)) <= 2097152
  end

  defp fa_calls_v4_number(x) when is_integer(x) do
    if fa_calls_v4_int(x), do: x, else: :erlang.integer_to_binary(x)
  end
  defp fa_calls_v4_value(x) when is_integer(x), do: fa_calls_v4_number(x)
  defp fa_calls_v4_value(x) when is_boolean(x), do: x
  defp fa_calls_v4_value(nil), do: :null
  defp fa_calls_v4_value(x) when is_binary(x) and byte_size(x) <= 8388608, do: x
  defp fa_calls_v4_value(x) when is_list(x) and length(x) <= 300000, do: :lists.map(&fa_calls_v4_number/1,x)
  defp fa_calls_v4_append(row,limit) do
    path = :os.getenv(~c"FAST_ANYTHING_OUTPUT")
    data = [:json.encode(row),10]
    true = :filelib.file_size(path) + :erlang.iolist_size(data) <= limit
    :ok = :file.write_file(path,data,[:append])
  end
`;

const writer = `
  defp fa_calls_v4_capture(args) do
    :ets.update_counter(:fa_calls_v4_gate,:attempts,1,{:attempts,0})
    true = fa_calls_v4_valid(args)
    args
  catch
    _,_ -> :skip
  end
  defp fa_calls_v4_save(:skip,_,_), do: :ok
  defp fa_calls_v4_save(args,value,ns) do
    true = :ets.lookup_element(:fa_calls_v4_gate,:records,2,0) < 16
    fa_calls_v4_append(%{args: args, value: fa_calls_v4_value(value), after: args, ns: ns},8388608)
    :ets.update_counter(:fa_calls_v4_gate,:records,1,{:records,0})
  catch
    _,_ -> :ok
  end
`;
