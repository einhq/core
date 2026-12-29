/** What a device is, by its class, in the words and with the icon the pages show it by. */

type DeviceClassLook = {
  /** One of them: "Plug". */
  word: string;
  /** All of them: "Plugs". */
  title: string;
  /** A Tabler icon's name. */
  icon: string;
};

/** The classes core's and the modules' drivers give, and the ones the documentation offers for a device made by hand. */
const CLASSES: Record<string, DeviceClassLook> = {
  boat: { word: 'Boat', title: 'Boats', icon: 'sailboat' },
  button: { word: 'Button', title: 'Buttons', icon: 'hand-click' },
  camera: { word: 'Camera', title: 'Cameras', icon: 'device-cctv' },
  car: { word: 'Car', title: 'Cars', icon: 'car' },
  gpu: { word: 'Graphics card', title: 'Graphics cards', icon: 'cpu-2' },
  host: { word: 'Computer', title: 'Computers', icon: 'server' },
  hub: { word: 'Hub', title: 'Hubs', icon: 'affiliate' },
  light: { word: 'Light', title: 'Lights', icon: 'bulb' },
  media: { word: 'Media player', title: 'Media players', icon: 'device-tv' },
  phone: { word: 'Phone', title: 'Phones', icon: 'device-mobile' },
  plug: { word: 'Plug', title: 'Plugs', icon: 'plug' },
  printer: { word: 'Printer', title: 'Printers', icon: 'printer' },
  router: { word: 'Router', title: 'Routers', icon: 'router' },
  sensor: { word: 'Sensor', title: 'Sensors', icon: 'temperature' },
  speaker: { word: 'Speaker', title: 'Speakers', icon: 'device-speaker' },
  storage: { word: 'Storage', title: 'Storage', icon: 'database' },
  switch: { word: 'Switch', title: 'Switches', icon: 'toggle-right' },
  tracker: { word: 'Tracker', title: 'Trackers', icon: 'map-pin' },
};

/** A class nobody described says its own name; a device without one is just a device. */
export const deviceClassLook = (name: string | undefined): DeviceClassLook => {
  if (!name) return { word: 'Device', title: 'Other devices', icon: 'plug' };
  const own = name[0].toUpperCase() + name.slice(1);
  return CLASSES[name] ?? { word: own, title: own, icon: 'plug' };
};
