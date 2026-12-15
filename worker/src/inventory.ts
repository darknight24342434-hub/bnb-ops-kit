/** Canonical physical inventory and OwlTing sellable-room mappings. */
export interface InventoryRoomType {
  type: "雙人房" | "四人房" | "雙人雅房";
  total: number;
  optional?: boolean;
}

export interface BuildingInventory {
  key: "1館" | "2館" | "3館" | "4館";
  officialName: string;
  styleName: string;
  owltingRoomConfigId: number;
  totalBuildings: 1;
  rooms: InventoryRoomType[];
}

export interface StandaloneInventoryMapping {
  owltingRoomConfigId: number;
  roomType: "雙人房" | "四人房";
  allocationNote: string;
}

export const BUILDING_INVENTORY: readonly BuildingInventory[] = [
  {
    key: "1館",
    officialName: "範例一館",
    styleName: "範例風格一 包棟",
    owltingRoomConfigId: 10001,
    totalBuildings: 1,
    rooms: [
      { type: "雙人房", total: 2 },
      { type: "四人房", total: 2 }
    ]
  },
  {
    key: "2館",
    officialName: "範例二館",
    styleName: "範例風格二 包棟",
    owltingRoomConfigId: 10002,
    totalBuildings: 1,
    rooms: [
      { type: "雙人房", total: 2 },
      { type: "四人房", total: 2 }
    ]
  },
  {
    key: "3館",
    officialName: "範例三館",
    styleName: "範例風格三 大棟",
    owltingRoomConfigId: 10003,
    totalBuildings: 1,
    rooms: [
      { type: "四人房", total: 4 },
      { type: "雙人雅房", total: 1, optional: true }
    ]
  },
  {
    key: "4館",
    officialName: "範例四館",
    styleName: "範例風格四 包棟",
    owltingRoomConfigId: 10004,
    totalBuildings: 1,
    rooms: [
      { type: "雙人房", total: 2 },
      { type: "四人房", total: 2 }
    ]
  }
] as const;

export const STANDALONE_INVENTORY: readonly StandaloneInventoryMapping[] = [
  {
    owltingRoomConfigId: 10101,
    roomType: "雙人房",
    allocationNote: "館別由管家依現場房況分配"
  },
  {
    owltingRoomConfigId: 10102,
    roomType: "四人房",
    allocationNote: "館別由管家依現場房況分配"
  }
] as const;

export const INVENTORY_TOTALS = {
  buildings: 4,
  fixedRooms: 16,
  optionalRooms: 1,
  fixedDoubleRooms: 6,
  fixedQuadRooms: 10,
  optionalDoubleTatamiRooms: 1
} as const;

