/** Public tool catalog of the official Oasis MCP server. */
export const OASIS_MCP_CATALOG: ReadonlyArray<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> = [
  {
    "name": "oasis_navigate",
    "description": "Navigate the active Oasis tab to a URL (accepts bare hostnames like example.com) and return the compact VMPrint SDL spatial scene sketch.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string"
        },
        "observe": {
          "type": "boolean"
        },
        "mode": {
          "type": "string",
          "enum": [
            "viewport",
            "document"
          ]
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "url"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_load_html",
    "description": "Load raw HTML directly into the active Oasis tab without starting a local server, optionally returning the SDL spatial scene sketch.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "html": {
          "type": "string"
        },
        "baseUrl": {
          "type": "string"
        },
        "observe": {
          "type": "boolean"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "html"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_observe",
    "description": "Observe the canonical VMPrint SDL spatial scene (compact handles like @e1, coordinates, states, offscreen summary, and revision token). Prefer this over screenshots for layout and interaction planning.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "mode": {
          "type": "string",
          "enum": [
            "viewport",
            "document",
            "subtree"
          ]
        },
        "handle": {
          "type": "string"
        },
        "includeOffscreenSummary": {
          "type": "boolean"
        },
        "includeNestedFrames": {
          "type": "boolean"
        },
        "format": {
          "type": "string",
          "enum": [
            "sketch",
            "json"
          ]
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_diff",
    "description": "Return a compact SDL spatial scene diff against the previous observation (or a specific sinceRevision token).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sinceRevision": {
          "type": "string"
        },
        "mode": {
          "type": "string",
          "enum": [
            "viewport",
            "document",
            "subtree"
          ]
        },
        "handle": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_find",
    "description": "Search the settled SDL spatial scene by visible text/name/href and/or node kind (BUTTON, LINK, INPUT, HEADING, SELECT, etc.).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string"
        },
        "kind": {
          "type": "string"
        },
        "maxResults": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_click",
    "description": "Click an element by its SDL handle (e.g. \"@e4\") with optional revision lock, button, double-click, or offset.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "revision": {
          "type": "string"
        },
        "button": {
          "type": "string",
          "enum": [
            "left",
            "middle",
            "right"
          ]
        },
        "clickCount": {
          "type": "number"
        },
        "offsetX": {
          "type": "number"
        },
        "offsetY": {
          "type": "number"
        },
        "ratioX": {
          "type": "number"
        },
        "ratioY": {
          "type": "number"
        },
        "altKey": {
          "type": "boolean"
        },
        "ctrlKey": {
          "type": "boolean"
        },
        "metaKey": {
          "type": "boolean"
        },
        "shiftKey": {
          "type": "boolean"
        },
        "includeDiff": {
          "type": "boolean"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "handle"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_type",
    "description": "Type text into an INPUT or TEXTAREA identified by its SDL handle.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "text": {
          "type": "string"
        },
        "clear": {
          "type": "boolean"
        },
        "keystrokes": {
          "type": "boolean"
        },
        "submit": {
          "type": "boolean"
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "handle",
        "text"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_fill_form",
    "description": "Fill multiple form fields in a single atomic call, optionally submitting with Enter.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "fields": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "handle": {
                "type": "string"
              },
              "text": {
                "type": "string"
              },
              "clear": {
                "type": "boolean"
              },
              "keystrokes": {
                "type": "boolean"
              }
            },
            "required": [
              "handle",
              "text"
            ]
          }
        },
        "submit": {
          "type": "boolean"
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "fields"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_select_option",
    "description": "Select an option on a <select> control identified by its SDL handle, matching by value, label, or 0-based index.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "value": {
          "type": "string"
        },
        "label": {
          "type": "string"
        },
        "index": {
          "type": "number"
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "handle"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_hover",
    "description": "Move the pointer over an SDL handle to trigger CSS :hover and pointerenter/mouseover handlers.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "revision": {
          "type": "string"
        },
        "offsetX": {
          "type": "number"
        },
        "offsetY": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "handle"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_drag",
    "description": "Drag the pointer from one SDL handle or coordinate to another handle, coordinate, or deltaX/deltaY offset.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "fromHandle": {
          "type": "string"
        },
        "from": {
          "type": "object",
          "properties": {
            "x": {
              "type": "number"
            },
            "y": {
              "type": "number"
            }
          },
          "required": [
            "x",
            "y"
          ]
        },
        "toHandle": {
          "type": "string"
        },
        "to": {
          "type": "object",
          "properties": {
            "x": {
              "type": "number"
            },
            "y": {
              "type": "number"
            }
          },
          "required": [
            "x",
            "y"
          ]
        },
        "deltaX": {
          "type": "number"
        },
        "deltaY": {
          "type": "number"
        },
        "steps": {
          "type": "number"
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_press_key",
    "description": "Press a keyboard key or modifier chord (e.g. \"Enter\", \"Escape\", \"Tab\", \"Meta+a\", \"Control+Enter\"), optionally focusing a handle first.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "key": {
          "type": "string"
        },
        "handle": {
          "type": "string"
        },
        "revision": {
          "type": "string"
        },
        "repeat": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "key"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_scroll",
    "description": "Scroll the active document to absolute (x, y) or relative (deltaX, deltaY) CSS pixel coordinates.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "x": {
          "type": "number"
        },
        "y": {
          "type": "number"
        },
        "deltaX": {
          "type": "number"
        },
        "deltaY": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_set_input_files",
    "description": "Attach local file path(s) to an <input type=\"file\"> identified by its SDL handle.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "files": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "handle",
        "files"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_screenshot",
    "description": "Capture a surgical PNG screenshot of either the active viewport, full document, explicit rect, or cropped tightly around a single SDL handle. Returns an MCP image block (and optionally saves to outputPath).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "handle": {
          "type": "string"
        },
        "padding": {
          "type": "number"
        },
        "rect": {
          "type": "object",
          "properties": {
            "x": {
              "type": "number"
            },
            "y": {
              "type": "number"
            },
            "width": {
              "type": "number"
            },
            "height": {
              "type": "number"
            }
          },
          "required": [
            "x",
            "y",
            "width",
            "height"
          ]
        },
        "fullDocument": {
          "type": "boolean"
        },
        "scale": {
          "type": "number"
        },
        "outputPath": {
          "type": "string"
        },
        "revision": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_pdf",
    "description": "Export the active page as a deterministic VMPrint vector PDF (supports report/app/continuous presets, paper formats, margins, pageRanges, and print/screen media).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "outputPath": {
          "type": "string"
        },
        "format": {
          "type": "string",
          "enum": [
            "LETTER",
            "LEGAL",
            "TABLOID",
            "A3",
            "A4",
            "A5"
          ]
        },
        "landscape": {
          "type": "boolean"
        },
        "mediaType": {
          "type": "string",
          "enum": [
            "print",
            "screen"
          ]
        },
        "layoutMode": {
          "type": "string",
          "enum": [
            "paged",
            "continuous"
          ]
        },
        "layoutWidth": {
          "oneOf": [
            {
              "type": "string",
              "enum": [
                "paper",
                "viewport"
              ]
            },
            {
              "type": "number"
            }
          ]
        },
        "shrinkToFit": {
          "type": "boolean"
        },
        "printBackground": {
          "type": "boolean"
        },
        "scale": {
          "type": "number"
        },
        "pageRanges": {
          "type": "string"
        },
        "title": {
          "type": "string"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_evaluate",
    "description": "Evaluate a JavaScript expression in the active page (or inside an iframe specified by index, name, or URL substring) and return the serialized result.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "expression": {
          "type": "string"
        },
        "frame": {
          "oneOf": [
            {
              "type": "number"
            },
            {
              "type": "string"
            }
          ]
        },
        "settle": {
          "type": "boolean"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "expression"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_frames",
    "description": "List active iframes on the current page, or observe the SDL spatial scene inside a specific iframe.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "frame": {
          "oneOf": [
            {
              "type": "number"
            },
            {
              "type": "string"
            }
          ]
        },
        "mode": {
          "type": "string",
          "enum": [
            "viewport",
            "document"
          ]
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_history",
    "description": "Navigate browser history: back, forward, or reload.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "back",
            "forward",
            "reload"
          ]
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_console",
    "description": "Read buffered console messages (log/info/warn/error) and uncaught page errors for the tab.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "clear": {
          "type": "boolean"
        },
        "limit": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_network",
    "description": "Read buffered network requests, responses, and failures for the tab.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "clear": {
          "type": "boolean"
        },
        "limit": {
          "type": "number"
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_cookies",
    "description": "Inspect or mutate cookies and portable storageState (cookies + localStorage across origins).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "get",
            "set",
            "clear",
            "export_storage_state",
            "import_storage_state"
          ]
        },
        "urls": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "cookies": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "storageState": {
          "type": "object"
        },
        "tabId": {
          "type": "string"
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_configure",
    "description": "Dynamically configure viewport size, colorScheme (light/dark), extraHTTPHeaders, or default JS dialog handling (accept/dismiss + promptText).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "viewport": {
          "type": "object",
          "properties": {
            "width": {
              "type": "number"
            },
            "height": {
              "type": "number"
            }
          },
          "required": [
            "width",
            "height"
          ]
        },
        "colorScheme": {
          "type": "string",
          "enum": [
            "light",
            "dark"
          ]
        },
        "extraHeaders": {
          "type": "object",
          "additionalProperties": {
            "type": "string"
          }
        },
        "dialogAction": {
          "type": "object",
          "properties": {
            "accept": {
              "type": "boolean"
            },
            "promptText": {
              "type": "string"
            }
          },
          "required": [
            "accept"
          ]
        },
        "tabId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "oasis_tabs",
    "description": "Manage multiple Oasis browser tabs: list open tabs, open a new tab, switch active tab, or close a tab.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "list",
            "new",
            "switch",
            "close"
          ]
        },
        "tabId": {
          "type": "string"
        },
        "url": {
          "type": "string"
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  }
];
