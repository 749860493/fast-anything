import { beam } from './functional/beam.js';

export const erlang = beam('erlang', ({ binding, params }, mode) => {
  const args = params.join(', '),
    call = binding.name + '(' + args + ')';
  const values = params.map((_, i) => 'FaCallsV4Arg' + i).join(', ');
  const record = mode === 'record';
  const branch = record
    ? `try
                FaCallsV4Args = fa_calls_v4_capture([${args}]),
                FaCallsV4Time = erlang:monotonic_time(nanosecond),
                FaCallsV4Value = ${call},
                fa_calls_v4_save(FaCallsV4Args,FaCallsV4Value,erlang:monotonic_time(nanosecond)-FaCallsV4Time),
                FaCallsV4Value
            after ets:delete(fa_calls_v4_gate,busy) end`
    : `try
                {ok, FaCallsV4File} = file:open(os:getenv("FAST_ANYTHING_INPUT"),[read,binary,raw]),
                fa_calls_v4_read(FaCallsV4File),
                ok = file:close(FaCallsV4File),
                erlang:halt(0)
            catch _:_ -> erlang:halt(2) end`;
  return `${call} ->
    case fa_calls_v4_claim() of
        false -> fa_calls_v4_original(${args});
        true -> ${branch}
    end.
${codec}
${
  record
    ? writer
    : `
fa_calls_v4_read(File) ->
    case file:read_line(File) of
        eof -> ok;
        {ok, Line} when byte_size(Line) =< 2097154 ->
            [${values}] = Args = json:decode(Line),
            true = fa_calls_v4_valid(Args),
            Value = ${binding.name}(${values}),
            fa_calls_v4_append(#{value => fa_calls_v4_value(Value), 'after' => Args},33554432),
            fa_calls_v4_read(File)
    end.
`
}
fa_calls_v4_original`;
});

const codec = String.raw`
fa_calls_v4_claim() ->
    T = fa_calls_v4_gate,
    case ets:whereis(T) of
        undefined -> try ets:new(T,[named_table,public,set]) catch error:badarg -> ok end;
        _ -> ok
    end,
    ets:lookup_element(T,attempts,2,0) < 64 andalso
    ets:lookup_element(T,records,2,0) < 16 andalso ets:insert_new(T,{busy,true}).

fa_calls_v4_int(X) -> is_integer(X) andalso X >= -9007199254740991 andalso X =< 9007199254740991.

fa_calls_v4_arg(X) when is_list(X) -> length(X) =< 300000 andalso lists:all(fun fa_calls_v4_int/1,X);
fa_calls_v4_arg(X) when is_binary(X) -> byte_size(X) =< 2097152;
fa_calls_v4_arg(X) -> is_boolean(X) orelse fa_calls_v4_int(X).

fa_calls_v4_valid(Args) ->
    lists:all(fun fa_calls_v4_arg/1,Args) andalso iolist_size(json:encode(Args)) =< 2097152.

fa_calls_v4_number(X) when is_integer(X) ->
    case fa_calls_v4_int(X) of true -> X; false -> integer_to_binary(X) end.

fa_calls_v4_value(X) when is_integer(X) -> fa_calls_v4_number(X);
fa_calls_v4_value(X) when is_boolean(X); X =:= null -> X;
fa_calls_v4_value(X) when is_binary(X), byte_size(X) =< 8388608 -> X;
fa_calls_v4_value(X) when is_list(X), length(X) =< 300000 -> lists:map(fun fa_calls_v4_number/1,X).

fa_calls_v4_append(Row,Limit) ->
    Path = os:getenv("FAST_ANYTHING_OUTPUT"),
    Data = [json:encode(Row),10],
    true = filelib:file_size(Path) + iolist_size(Data) =< Limit,
    ok = file:write_file(Path,Data,[append]).
`;

const writer = `
fa_calls_v4_capture(Args) ->
    try
        ets:update_counter(fa_calls_v4_gate,attempts,1,{attempts,0}),
        true = fa_calls_v4_valid(Args),
        Args
    catch _:_ -> skip end.

fa_calls_v4_save(skip,_,_) -> ok;
fa_calls_v4_save(Args,Value,Ns) ->
    try
        true = ets:lookup_element(fa_calls_v4_gate,records,2,0) < 16,
        fa_calls_v4_append(#{args => Args, value => fa_calls_v4_value(Value), 'after' => Args, ns => Ns},8388608),
        ets:update_counter(fa_calls_v4_gate,records,1,{records,0})
    catch _:_ -> ok end.
`;
