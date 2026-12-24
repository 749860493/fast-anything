port module Main exposing (main)

import Platform
import Usage


port readings : (( List Int, Int ) -> msg) -> Sub msg


port count : Int -> Cmd msg


main : Program () () ( List Int, Int )
main =
    Platform.worker
        { init = \_ -> ( (), Cmd.none )
        , subscriptions = \_ -> readings identity
        , update = \( samples, limit ) _ -> ( (), count (Usage.countAbove samples limit) )
        }
