const mongoose = require("mongoose");
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const https = require("https");
const createCSVWriter = require("csv-writer").createObjectCsvWriter;
const { requireAuth } = require("./middleware/auth");
const User = require("./models/User");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
// Removed nodemailer - now using Brevo API directly
const { BlobServiceClient } = require('@azure/storage-blob');
//const { getBlobSasUrl } = require("./lib/SASURL");
require("dotenv").config();

// Debug: Log environment variables (mask sensitive data)
console.log("Environment variables loaded:");
console.log("BREVO_API_KEY:", process.env.BREVO_API_KEY ? `${process.env.BREVO_API_KEY.substring(0, 10)}... (${process.env.BREVO_API_KEY.length} chars)` : "NOT SET");
console.log("BREVO_SENDER_NAME:", process.env.BREVO_SENDER_NAME || "NOT SET");
console.log("BREVO_SENDER_EMAIL:", process.env.BREVO_SENDER_EMAIL || "NOT SET");


const app = express();

app.use(express.json());
app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN,
    credentials: true,
    exposedHeaders: ["set-cookie"],
  })
);
app.use(cookieParser());

const maxAge = 3 * 24 * 60 * 60;

const createToken = (user, department) => {
  return jwt.sign({ user, department }, process.env.SECRET_KEY, { expiresIn: maxAge });
};

// Function to send emails via Brevo API
const sendEmail = async (recipient, subject, htmlContent) => {
  // Validate required environment variables
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const senderName = process.env.BREVO_SENDER_NAME?.trim();
  const senderEmail = process.env.BREVO_SENDER_EMAIL?.trim();

  // Debug: Log what we found
  console.log("Checking environment variables:");
  console.log("BREVO_API_KEY exists:", !!process.env.BREVO_API_KEY);
  console.log("BREVO_API_KEY value length:", process.env.BREVO_API_KEY?.length || 0);
  console.log("BREVO_SENDER_NAME exists:", !!process.env.BREVO_SENDER_NAME);
  console.log("BREVO_SENDER_EMAIL exists:", !!process.env.BREVO_SENDER_EMAIL);

  if (!apiKey) {
    console.error("BREVO_API_KEY environment variable is not set");
    console.error("Available env vars starting with BREVO:", Object.keys(process.env).filter(k => k.startsWith('BREVO')));
    return { success: false, error: new Error("BREVO_API_KEY is not configured. Please check your .env file in the csetechutsav25_user_admin_backend folder.") };
  }
  if (!senderEmail) {
    console.error("BREVO_SENDER_EMAIL environment variable is not set");
    return { success: false, error: new Error("BREVO_SENDER_EMAIL is not configured") };
  }
  if (!senderName) {
    console.error("BREVO_SENDER_NAME environment variable is not set");
    return { success: false, error: new Error("BREVO_SENDER_NAME is not configured") };
  }

  // Brevo API endpoint
  const apiUrl = "https://api.brevo.com/v3/smtp/email";

  // Email payload for Brevo API
  const emailData = {
    sender: {
      name: senderName,
      email: senderEmail,
    },
    to: [
      {
        email: recipient,
      },
    ],
    subject: subject,
    htmlContent: htmlContent,
  };

  try {
    // Use fetch if available (Node.js 18+), otherwise use https module
    let response, responseData;
    
    if (typeof fetch !== 'undefined') {
      // Node.js 18+ has fetch built-in
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(emailData),
      });
      responseData = await response.json();
    } else {
      // Fallback for older Node.js versions using https module
      const result = await new Promise((resolve, reject) => {
        const url = new URL(apiUrl);
        const postData = JSON.stringify(emailData);
        
        const options = {
          hostname: url.hostname,
          port: 443,
          path: url.pathname,
          method: 'POST',
          headers: {
            'api-key': apiKey,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Content-Length': Buffer.byteLength(postData)
          }
        };

        const req = https.request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              resolve({ 
                ok: res.statusCode >= 200 && res.statusCode < 300, 
                status: res.statusCode, 
                data: parsed 
              });
            } catch (e) {
              reject(e);
            }
          });
        });

        req.on('error', (e) => {
          reject(e);
        });

        req.write(postData);
        req.end();
      });
      
      response = { ok: result.ok, status: result.status };
      responseData = result.data;
    }

    if (!response.ok) {
      console.error("Brevo API error:", {
        status: response.status,
        error: responseData,
      });

      let errorMessage = "Failed to send email. ";
      if (response.status === 401) {
        errorMessage += "Invalid API key. Please check your BREVO_API_KEY.";
      } else if (response.status === 400) {
        errorMessage += `Invalid request: ${responseData.message || JSON.stringify(responseData)}`;
      } else if (response.status === 403) {
        errorMessage += "API key doesn't have permission to send emails.";
      } else {
        errorMessage += `Error: ${responseData.message || `HTTP ${response.status}`}`;
      }

      return { success: false, error: new Error(errorMessage) };
    }

    console.log("Email sent successfully:", responseData);
    return { success: true, messageId: responseData.messageId || "sent" };
  } catch (error) {
    console.error("Error sending email:", error);
    return { success: false, error: error };
  }
};



// Login endpoint with department-specific access
app.post("/", (req, res) => {
  const { username, password } = req.body;
  
  // Super admin login
  if (username === process.env.SUPER_ADMIN_USERNAME && password === process.env.SUPER_ADMIN_PASSWORD) {
    const token = createToken("super_admin", "all");
    res.cookie("auth_token", token, {
      maxAge: maxAge * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });
    res.status(200).json({ msg: "success", user: "super_admin", department: "all" });
  } 
  // Department admin logins
  else if (username === process.env.CSE_ADMIN_USERNAME && password === process.env.CSE_ADMIN_PASSWORD) {
    const token = createToken("department_admin", "CSE");
    res.cookie("auth_token", token, {
      maxAge: maxAge * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });
    res.status(200).json({ msg: "success", user: "department_admin", department: "CSE" });
  }
  else if (username === process.env.IT_ADMIN_USERNAME && password === process.env.IT_ADMIN_PASSWORD) {
    const token = createToken("department_admin", "IT");
    res.cookie("auth_token", token, {
      maxAge: maxAge * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });
    res.status(200).json({ msg: "success", user: "department_admin", department: "IT" });
  }
  else if (username === process.env.CSBS_ADMIN_USERNAME && password === process.env.CSBS_ADMIN_PASSWORD) {
    const token = createToken("department_admin", "CSBS");
    res.cookie("auth_token", token, {
      maxAge: maxAge * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });
    res.status(200).json({ msg: "success", user: "department_admin", department: "CSBS" });
  }
  else if (username === process.env.DS_ADMIN_USERNAME && password === process.env.DS_ADMIN_PASSWORD) {
    const token = createToken("department_admin", "DS");
    res.cookie("auth_token", token, {
      maxAge: maxAge * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });
    res.status(200).json({ msg: "success", user: "department_admin", department: "DS" });
  }
  else {
    res.status(400).json({ msg: "Invalid credentials" });
  }
});

// Get data endpoint with department filtering
app.get("/getData", requireAuth, (req, res) => {
  // Get department from JWT token
  const department = req.user.department;
  
  let query = {};
  // If department is specified and not 'all', filter by department
  if (department && department !== 'all') {
    query = { selectedDepartment: department };
  }
  
  User.find(query)
    .then((result) => {
      res.status(200).json(result);
    })
    .catch((err) => {
      console.error("Error fetching data:", err); // Add detailed error logging
      res.status(500).json({ msg: "Error fetching data", error: err.message }); // Return detailed error message
    });
});

// Endpoint to get payment screenshot SAS URL from Azure Blob Storage
app.get("/getPaymentImage/:id", requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user || !user.transactionScreenshot) {
      return res.status(404).json({ msg: "Image not found" });
    }
    
    // Return the direct URL instead of generating a SAS token
    const imageUrl = user.transactionScreenshot;
    
    res.status(200).json({ imageUrl });
  } catch (err) {
    console.error("Error retrieving payment image:", err);
    res.status(500).json({ msg: "Server error" });
  }
});

// Update payment status endpoint
app.put("/update", requireAuth, async (req, res) => {
  const { _id, paid, fullName, email, transactionNumber } = req.body;
  
  try {
    await User.updateOne(
      { _id: _id },
      { paid: paid, transactionNumber: paid ? transactionNumber : "" }
    );
    
    // Create email content based on payment status
    const subject = paid 
      ? "Techutsav25 -Panorama - Payment Verification Successful" 
      : "Techutsav25 -Panorama - Payment Verification Failed";
    
    const htmlContent = paid
      ? `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
          <h2 style="color: #4CAF50;">Payment Successfully Verified!</h2>
          <p>Dear ${fullName},</p>
          <p>Your payment has been successfully verified by the Administrator.</p>
          <p>Our Team is very eager to meet you up in the event. Wish you have a safe journey.</p>
          <p>If you have any questions, please don't hesitate to contact us.</p>
          <p>Regards,<br>Team Techutsav25 -Panorama</p>
        </div>`
      : `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
          <h2 style="color: #F44336;">Payment Verification Failed</h2>
          <p>Dear ${fullName},</p>
          <p>Your payment transaction address is not matched. Please check the transaction ID of your payment and try once again.</p>
          <p>If you need any assistance, please contact our support team.</p>
          <p>Thank you.</p>
          <p>Regards,<br>Team Techutsav25 -Panorama</p>
        </div>`;
    
    // Send email notification using Brevo
    const emailResult = await sendEmail(email, subject, htmlContent);
    if (!emailResult.success) {
      return res.status(400).json({ msg: "Email sending failed", error: emailResult.error });
    }
    
    res.status(200).json({ msg: "Success", emailId: emailResult.messageId });
  } catch (err) {
    console.error(err);
    res.status(400).json({ msg: "Error updating record" });
  }
});

const studentData = [
  { id: "sno", title: "S No" },
  { id: "email", title: "Email" },
  { id: "fullName", title: "Full Name" },
  { id: "phoneNumber", title: "Phone" },
  { id: "collegeName", title: "College Name" },
  { id: "department", title: "Department" },
  { id: "paid", title: "Paid" },
  { id: "transactionNumber", title: "Transaction Number" },
  { id: "selectedDepartment", title: "Selected Department" },
];

const fileUrl = "./files/userData.csv";

const csvWriter = createCSVWriter({
  path: fileUrl,
  header: studentData,
});

// Download data endpoint with department filtering


const createCsvWriter = require("csv-writer").createObjectCsvWriter;



app.get("/downloadData", requireAuth, async (req, res) => {
  const department = req.user.department;

  try {
    // Remove existing CSV file safely
    if (fs.existsSync(fileUrl)) {
      fs.unlinkSync(fileUrl);
    }

    let query = {};
    if (department && department !== "all") {
      query = { selectedDepartment: department };
    }

    const data = await User.find(query);

    const newList = data.map(
      (
        {
          email,
          fullName,
          phoneNumber,
          collegeName,
          department,
          paid,
          transactionNumber,
          transactionScreenshot,
          selectedDepartment,
        },
        index
      ) => ({
        sno: index + 1,
        email,
        fullName,
        phoneNumber,
        collegeName,
        department,
        paid: paid ? "Yes" : "No",
        transactionNumber,
        transactionScreenshot, // Include image URL
        selectedDepartment,
      })
    );

    const csvWriter = createCsvWriter({
      path: fileUrl,
      header: [
        { id: "sno", title: "S.No" },
        { id: "email", title: "Email" },
        { id: "fullName", title: "Full Name" },
        { id: "phoneNumber", title: "Phone Number" },
        { id: "collegeName", title: "College Name" },
        { id: "department", title: "Department" },
        { id: "paid", title: "Paid" },
        { id: "transactionNumber", title: "Transaction Number" },
        { id: "transactionScreenshot", title: "Transaction Screenshot" }, // Added image URL
        { id: "selectedDepartment", title: "Selected Department" },
      ],
    });

    await csvWriter.writeRecords(newList);
    res.status(200).download(fileUrl);
  } catch (err) {
    console.error("Error generating CSV:", err);
    res.status(400).json({ msg: "Error downloading data" });
  }
});



mongoose
  .connect(process.env.DB_URL)
  .then(() => {
    console.log("DB CONNECTION SUCCESSFUL");
    app.listen(process.env.PORT, () => {
      console.log("Server Started in PORT: " + process.env.PORT);
    });
  })
  .catch((err) => {
    console.log(err);
  });