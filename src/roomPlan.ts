import { useMemo } from 'react'
import type { BufferGeometry } from 'three'
import type { Grid } from './navigation'
import type { Room } from './scene'
import type { Viewpoint } from './viewpoints'
import { surveyRoom } from './structureViews'

export interface RoomSurvey {
  room:Room
  shots:Viewpoint[]
  geometry:BufferGeometry
  grid:Grid
}

export function useRoomPlan({room,shots,geometry}:RoomSurvey) {
  return useMemo(()=>surveyRoom(room,shots,geometry),[room,shots,geometry])
}
